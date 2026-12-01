import Foundation

// Voice calls and voice cloning with Reverb-TTS (https://github.com/software-mansion-labs/Reverb-TTS) and Whisper
// (mirrors apps/web/src/shared/voice.ts). Each app runs Reverb-TTS + Higgs Audio v2 24 kHz codec on-device
// (XNNPACK + CoreML via ExecuTorch on iOS/macOS), with on-demand model downloads proxied through Dex (/api/voice/model/<key>).
// Cloned voices are encoded on-device into compact [8, frames] uint16 codec codes (~4-10 KB), stored in DexAgent,
// and synced across Web, iOS, and Android.
//
// The text rules are the web's regular expressions, run with NSRegularExpression (UTF-16, like JavaScript's strings).
// Where ICU reads a pattern differently from JavaScript, it's spelled out: `\s` as JavaScript's whitespace, `\b` as an
// ASCII word's start, `\d` as ASCII digits, and the end of the text as `\z`.

/// Languages Reverb-TTS speaks.
public enum ReverbLanguage: String, CaseIterable, Codable, Sendable, Hashable, Identifiable {
    case en, de, es, fr, it, pl, pt

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .en: "English"
        case .de: "German"
        case .es: "Spanish"
        case .fr: "French"
        case .it: "Italian"
        case .pl: "Polish"
        case .pt: "Portuguese"
        }
    }
}

/// Metadata for one of Reverb-TTS's 16 built-in preset voices.
public struct PresetVoiceInfo: Sendable, Hashable, Identifiable {
    public let id: String
    public let label: String
    public let language: ReverbLanguage
    public let style: String

    public var voice: Voice { Voice(uncheckedId: id) }

    public init(id: String, label: String, language: ReverbLanguage, style: String) {
        self.id = id; self.label = label; self.language = language; self.style = style
    }
}

/// A voice on calls: one of Reverb-TTS's 16 preset voices, or a user's cloned voice (`custom-...`).
/// Legacy tiny-voca ids (`F2`, `M2`) normalize automatically to `en_female_narrator` and `en_male_narrator_1`.
public struct Voice: RawRepresentable, Codable, Sendable, Hashable, Identifiable, CustomStringConvertible {
    public let rawValue: String

    public var id: String { rawValue }
    public var description: String { rawValue }

    public static let customPrefix = "custom-"

    public static let enFemaleNarrator = Voice(uncheckedId: "en_female_narrator")
    public static let enMaleNarrator1 = Voice(uncheckedId: "en_male_narrator_1")
    public static let enMaleNarrator2 = Voice(uncheckedId: "en_male_narrator_2")
    public static let enFemaleWhisper = Voice(uncheckedId: "en_female_whisper")
    public static let enMaleAngry = Voice(uncheckedId: "en_male_angry")
    public static let deFemaleStandard = Voice(uncheckedId: "de_female_standard")
    public static let deMaleStandard = Voice(uncheckedId: "de_male_standard")
    public static let esMaleStandard1 = Voice(uncheckedId: "es_male_standard_1")
    public static let esMaleStandard2 = Voice(uncheckedId: "es_male_standard_2")
    public static let frFemaleStandard = Voice(uncheckedId: "fr_female_standard")
    public static let frMaleStandard = Voice(uncheckedId: "fr_male_standard")
    public static let itMaleStandard = Voice(uncheckedId: "it_male_standard")
    public static let itMaleExpressive = Voice(uncheckedId: "it_male_expressive")
    public static let plMaleStandard = Voice(uncheckedId: "pl_male_standard")
    public static let ptFemaleStandard = Voice(uncheckedId: "pt_female_standard")
    public static let ptMaleStandard = Voice(uncheckedId: "pt_male_standard")

    /// Legacy tiny-voca aliases kept for source & test ergonomics.
    public static let f2 = enFemaleNarrator
    public static let m2 = enMaleNarrator1

    /// Reverb-TTS's 16 built-in preset voices (matching `PRESET_VOICE_LIST` on the web).
    public static let presets: [PresetVoiceInfo] = [
        PresetVoiceInfo(id: "en_female_narrator", label: "Narrator (female)", language: .en, style: "Clear, warm"),
        PresetVoiceInfo(id: "en_male_narrator_1", label: "Narrator (male)", language: .en, style: "Calm, steady"),
        PresetVoiceInfo(id: "en_male_narrator_2", label: "Storyteller (male)", language: .en, style: "Deep, expressive"),
        PresetVoiceInfo(id: "en_female_whisper", label: "Soft (female)", language: .en, style: "Gentle, close"),
        PresetVoiceInfo(id: "en_male_angry", label: "Intense (male)", language: .en, style: "Bold, dramatic"),
        PresetVoiceInfo(id: "de_female_standard", label: "German (female)", language: .de, style: "Natural"),
        PresetVoiceInfo(id: "de_male_standard", label: "German (male)", language: .de, style: "Natural"),
        PresetVoiceInfo(id: "es_male_standard_1", label: "Spanish (male 1)", language: .es, style: "Natural"),
        PresetVoiceInfo(id: "es_male_standard_2", label: "Spanish (male 2)", language: .es, style: "Warm"),
        PresetVoiceInfo(id: "fr_female_standard", label: "French (female)", language: .fr, style: "Natural"),
        PresetVoiceInfo(id: "fr_male_standard", label: "French (male)", language: .fr, style: "Natural"),
        PresetVoiceInfo(id: "it_male_standard", label: "Italian (male)", language: .it, style: "Natural"),
        PresetVoiceInfo(id: "it_male_expressive", label: "Italian (expressive)", language: .it, style: "Expressive"),
        PresetVoiceInfo(id: "pl_male_standard", label: "Polish (male)", language: .pl, style: "Natural"),
        PresetVoiceInfo(id: "pt_female_standard", label: "Portuguese (female)", language: .pt, style: "Natural"),
        PresetVoiceInfo(id: "pt_male_standard", label: "Portuguese (male)", language: .pt, style: "Natural")
    ]

    /// All 16 built-in preset voices.
    public static let allCases: [Voice] = presets.map(\.voice)

    private static let presetById: [String: PresetVoiceInfo] = Dictionary(uniqueKeysWithValues: presets.map { ($0.id, $0) })

    /// Maps legacy tiny-voca voice ids saved on older sidekicks to Reverb presets.
    public static let legacyMap: [String: String] = [
        "F2": "en_female_narrator",
        "M2": "en_male_narrator_1"
    ]

    /// Default fallback voices picked deterministically from an id when no voice is set.
    private static let defaultFallbacks: [Voice] = [.enFemaleNarrator, .enMaleNarrator1]

    fileprivate init(uncheckedId: String) {
        self.rawValue = uncheckedId
    }

    public init?(rawValue: String) {
        guard let normalized = Self.normalize(rawValue) else { return nil }
        self.rawValue = normalized
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try container.decode(String.self)
        guard let value = Voice(rawValue: raw) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unknown voice id: \(raw)")
        }
        self = value
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    public static func isPreset(_ id: String) -> Bool { presetById[id] != nil }

    public static func isCustom(_ id: String) -> Bool {
        id.hasPrefix(customPrefix) && id.count > customPrefix.count
    }

    /// Normalizes a stored voice id (resolving legacy F2/M2 ids); returns nil if unknown.
    public static func normalize(_ voice: String?, knownCustomIds: Set<String>? = nil) -> String? {
        guard let voice, !voice.isEmpty else { return nil }
        if let mapped = legacyMap[voice] { return mapped }
        if isPreset(voice) { return voice }
        if isCustom(voice) {
            if let knownCustomIds, !knownCustomIds.contains(voice) { return nil }
            return voice
        }
        return nil
    }

    public var isPreset: Bool { Self.isPreset(rawValue) }
    public var isCustom: Bool { Self.isCustom(rawValue) }
    public var presetInfo: PresetVoiceInfo? { Self.presetById[rawValue] }

    public var language: ReverbLanguage { presetInfo?.language ?? .en }
    public var style: String { presetInfo?.style ?? "Cloned voice" }
    public var label: String { presetInfo?.label ?? "Cloned voice" }

    public func label(customVoices: [CustomVoiceSummary]) -> String {
        if let preset = presetInfo { return preset.label }
        if let custom = customVoices.first(where: { $0.id == rawValue }) { return custom.name }
        return "Cloned voice"
    }

    public func language(customVoices: [CustomVoiceSummary]) -> ReverbLanguage {
        if let preset = presetInfo { return preset.language }
        if let custom = customVoices.first(where: { $0.id == rawValue }) { return custom.language }
        return .en
    }

    /// A sidekick, agent, or chat without a voice of its own gets one deterministically from its id, so it stays the
    /// same from call to call (the web's `voiceOf`: a 32-bit hash over the first UTF-16 unit of each character of the id).
    public static func of(id: String, voice: String? = nil, knownCustomIds: Set<String>? = nil) -> Voice {
        if let normalized = normalize(voice, knownCustomIds: knownCustomIds) {
            return Voice(uncheckedId: normalized)
        }
        var hash: UInt32 = 0
        for scalar in id.unicodeScalars {
            let unit = UInt32(String(scalar).utf16.first ?? 0)
            hash = hash &* 31 &+ unit
        }
        return defaultFallbacks[Int(hash % UInt32(defaultFallbacks.count))]
    }
}

/// Lightweight metadata for a user-cloned voice synced in DexState (no raw codec codes).
public struct CustomVoiceSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var language: ReverbLanguage
    public var transcript: String
    public var frames: Int
    public var speechFrames: Int
    public var duration: Double
    public var createdAt: Double
    public var updatedAt: Double

    public init(id: String, name: String, language: ReverbLanguage = .en, transcript: String, frames: Int,
                speechFrames: Int? = nil, duration: Double? = nil, createdAt: Double = 0, updatedAt: Double = 0) {
        self.id = id; self.name = name; self.language = language; self.transcript = transcript; self.frames = frames
        self.speechFrames = speechFrames ?? frames
        self.duration = duration ?? (Double(frames) / Double(VoiceCodec.frameRate))
        self.createdAt = createdAt; self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey { case id, name, language, transcript, frames, speechFrames, duration, createdAt, updatedAt }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = c.value(.name, default: "Cloned voice")
        language = ReverbLanguage(rawValue: c.value(.language, default: "en")) ?? .en
        transcript = c.value(.transcript, default: "")
        frames = c.value(.frames, default: 75)
        speechFrames = c.value(.speechFrames, default: frames)
        duration = c.value(.duration, default: Double(frames) / Double(VoiceCodec.frameRate))
        createdAt = c.value(.createdAt, default: 0)
        updatedAt = c.value(.updatedAt, default: 0)
    }

    public var voice: Voice { Voice(uncheckedId: id) }
}

/// Full custom cloned voice payload including base64-encoded little-endian uint16[8 * frames] codec codes.
public struct CustomVoiceData: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var language: ReverbLanguage
    public var transcript: String
    public var frames: Int
    public var speechFrames: Int
    public var duration: Double
    public var createdAt: Double
    public var updatedAt: Double
    public var codesB64: String

    public init(id: String, name: String, language: ReverbLanguage = .en, transcript: String, frames: Int,
                speechFrames: Int? = nil, duration: Double? = nil, createdAt: Double = 0, updatedAt: Double = 0, codesB64: String) {
        self.id = id; self.name = name; self.language = language; self.transcript = transcript; self.frames = frames
        self.speechFrames = speechFrames ?? frames
        self.duration = duration ?? (Double(frames) / Double(VoiceCodec.frameRate))
        self.createdAt = createdAt; self.updatedAt = updatedAt; self.codesB64 = codesB64
    }

    public var summary: CustomVoiceSummary {
        CustomVoiceSummary(id: id, name: name, language: language, transcript: transcript, frames: frames,
                           speechFrames: speechFrames, duration: duration, createdAt: createdAt, updatedAt: updatedAt)
    }

    public func toReference() throws -> ReverbVoiceReference {
        let codes = try VoiceCodec.decodeCodesB64(codesB64)
        return ReverbVoiceReference(id: id, name: name, language: language, transcript: transcript,
                                    frames: frames, speechFrames: speechFrames, codes: codes)
    }
}

/// Draft accepted by DexAgent.saveVoice (create new cloned voice or update metadata of an existing one).
public struct CustomVoiceDraft: Codable, Sendable, Hashable {
    public var id: String?
    public var name: String
    public var language: ReverbLanguage
    public var transcript: String
    public var frames: Int?
    public var speechFrames: Int?
    public var codesB64: String?

    public init(id: String? = nil, name: String, language: ReverbLanguage = .en, transcript: String,
                frames: Int? = nil, speechFrames: Int? = nil, codesB64: String? = nil) {
        self.id = id; self.name = name; self.language = language; self.transcript = transcript
        self.frames = frames; self.speechFrames = speechFrames; self.codesB64 = codesB64
    }
}

/// Resolved voice reference ready for Reverb-TTS synthesis on any platform.
public struct ReverbVoiceReference: Sendable, Hashable {
    public let id: String
    public let name: String
    public let language: ReverbLanguage
    public let transcript: String
    public let frames: Int
    public let speechFrames: Int
    /// 8 x frames codebook-major integers in [0, 1024).
    public let codes: [Int32]

    public init(id: String, name: String, language: ReverbLanguage, transcript: String,
                frames: Int, speechFrames: Int? = nil, codes: [Int32]) {
        self.id = id; self.name = name; self.language = language; self.transcript = transcript
        self.frames = frames; self.speechFrames = speechFrames ?? frames; self.codes = codes
    }
}

/// Constants and compact uint16-LE base64 codec encoding shared with Web and Android.
public enum VoiceCodec {
    public static let codebooks = 8
    public static let codes = 1024
    public static let maskCode: Int64 = 1024
    public static let frameRate = 25
    public static let frameSamples = 960
    public static let minSeconds = 3
    public static let maxSeconds = 20
    public static let minFrames = minSeconds * frameRate // 75
    public static let maxFrames = maxSeconds * frameRate // 500
    public static let maxNameChars = 60
    public static let maxTranscriptChars = 2_000

    /// Encodes [8 * frames] codec codes (0..1023) into compact base64 little-endian uint16.
    public static func encodeCodesB64(_ codes: [Int32]) -> String {
        var bytes = Data(count: codes.count * 2)
        bytes.withUnsafeMutableBytes { raw in
            let out = raw.bindMemory(to: UInt8.self)
            for (index, code) in codes.enumerated() {
                let value = UInt16(truncatingIfNeeded: code)
                out[index * 2] = UInt8(value & 0xff)
                out[index * 2 + 1] = UInt8((value >> 8) & 0xff)
            }
        }
        return bytes.base64EncodedString()
    }

    /// Decodes base64 little-endian uint16 back into [Int32] codec codes.
    public static func decodeCodesB64(_ b64: String) throws -> [Int32] {
        guard let data = Data(base64Encoded: b64), !data.isEmpty, data.count % 2 == 0 else {
            throw VoiceError("Invalid voice codec data.")
        }
        let count = data.count / 2
        var result = [Int32](repeating: 0, count: count)
        data.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            for i in 0..<count {
                let lo = Int32(bytes[i * 2])
                let hi = Int32(bytes[i * 2 + 1])
                result[i] = lo | (hi << 8)
            }
        }
        return result
    }
}

/// Keys served by Dex's `/api/voice/model/<key>` proxy for iOS/macOS ExecuTorch models.
public enum VoiceModelKey: String, CaseIterable, Sendable, Hashable {
    case reverbXnnpack8da8w = "reverb-xnnpack-8da8w.pte"
    case reverbMlxInt4 = "reverb-mlx-int4.pte"
    case reverbCodecDecoderCoreML = "reverb-codec-decoder-coreml-fp16.pte"
    case reverbCodecEncoderXnnpack = "reverb-codec-encoder-xnnpack-int8.pte"
    case reverbCodecEncoderCoreML = "reverb-codec-encoder-coreml-int4.pte"
    case reverbTokenizer = "reverb-tokenizer.json"
    case whisperBaseCoreML = "whisper-base-coreml-fp16.pte"
    case whisperBaseMlx = "whisper-base-mlx-int8.pte"
    case whisperTokenizer = "whisper-tokenizer.json"
    // Legacy tiny-voca (kept for backward compatibility with older tests/endpoints).
    case legacyTinyVoca = "model.onnx"

    /// Pinned upstream revision tag used as the cache-busting query string (`?v=...`).
    public var version: String {
        switch self {
        case .reverbXnnpack8da8w, .reverbMlxInt4, .reverbTokenizer: VoiceText.reverbRevision
        case .reverbCodecDecoderCoreML, .reverbCodecEncoderXnnpack, .reverbCodecEncoderCoreML: VoiceText.reverbCodecRevision
        case .whisperBaseCoreML, .whisperBaseMlx, .whisperTokenizer: VoiceText.whisperRevision
        case .legacyTinyVoca: String(VoiceText.revision.prefix(12))
        }
    }

    /// Approximate size in bytes for weighted multi-file download progress before Content-Length arrives.
    public var approximateBytes: Int64 {
        switch self {
        case .reverbXnnpack8da8w: 326_000_000
        case .reverbMlxInt4: 232_000_000
        case .reverbCodecDecoderCoreML: 44_000_000
        case .reverbCodecEncoderXnnpack: 400_000_000
        case .reverbCodecEncoderCoreML: 136_000_000
        case .reverbTokenizer: 2_200_000
        case .whisperBaseCoreML: 146_000_000
        case .whisperBaseMlx: 103_000_000
        case .whisperTokenizer: 2_500_000
        case .legacyTinyVoca: 18_000_000
        }
    }
}

public extension CharacterProfile {
    /// Their voice on calls: their own, or the one picked from their id.
    var callVoice: Voice { Voice.of(id: id, voice: voice) }

    func callVoice(knownCustomIds: Set<String>?) -> Voice {
        Voice.of(id: id, voice: voice, knownCustomIds: knownCustomIds)
    }
}

public extension AgentProfile {
    /// The agent's voice on calls: their own, falling back to default voice or deterministic id pick.
    func callVoice(defaultVoice: String? = nil, knownCustomIds: Set<String>? = nil) -> Voice {
        Voice.of(id: id, voice: voice ?? defaultVoice, knownCustomIds: knownCustomIds)
    }
}

public enum VoiceText {
    /// Pinned Hugging Face revision tags matching `apps/web/src/shared/voice.ts`.
    public static let reverbRevision = "v1.0.0"
    public static let reverbCodecRevision = "v1.0.0"
    public static let whisperRevision = "v0.11.1"
    /// Legacy tiny-voca revision (kept for backward compatibility).
    public static let revision = "e5f9b11651a4db525fb207a56a91e4df2d1dd387"
    /// Reverb-TTS (and Higgs Audio v2) sample rate: 24 kHz mono.
    public static let sampleRate = 24_000
    /// Whisper audio input sample rate: 16 kHz mono.
    public static let whisperSampleRate = 16_000
    /// The longest text one prepare/phonemes request takes.
    public static let maxSpokenCharacters = 4_000

    // MARK: Sentences

    /// JavaScript's `\s` (ICU's differs a little).
    static let space = #"[\t\n\u000B\f\r    -     　﻿]"#
    static let notSpace = #"[^\t\n\u000B\f\r    -     　﻿]"#

    private static func regex(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
        // swiftlint:disable:next force_try
        try! NSRegularExpression(pattern: pattern.replacingOccurrences(of: "\\s", with: space).replacingOccurrences(of: "\\S", with: notSpace), options: options)
    }

    private static let spaces = regex(#"\s+"#)
    private static let edges = regex(#"^\s+|\s+\z"#)
    private static let boundary = regex(#"(?<=[.!?…]["')\]]?)\s+(?=["'(\[]?[A-Z0-9])"#)
    /// ABBREVIATIONS, matched against the text with A–Z lowered (the web's `i` flag), and its `\b` as "no ASCII word
    /// character before".
    private static let abbreviation = regex(#"(?:(?<![A-Za-z0-9_])(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|no|inc|ltd|co|e\.g|i\.e|a\.m|p\.m)|(?<![A-Za-z0-9_])[a-z])\.\z"#)
    private static let letterOrDigit = regex(#"[\p{L}\p{N}]"#)

    /// Sentences, without breaking after titles, initials, or inside numbers.
    public static func sentences(_ text: String) -> [String] {
        var parts: [String] = []
        var current = ""
        for piece in split(trim(replace(spaces, in: text, with: " ")), at: boundary) {
            current = current.isEmpty ? piece : "\(current) \(piece)"
            if !matches(abbreviation, asciiLowercased(current)) {
                parts.append(current)
                current = ""
            }
        }
        if !current.isEmpty { parts.append(current) }
        return parts.filter { matches(letterOrDigit, $0) }
    }

    private static let trailingSpace = regex(#"\s+\z"#)
    private static let lastMarked = regex(#"[.!?…,;:]["'”’)\]»]*\z"#)
    private static let anyStop = regex(#"[.!?…]"#)
    private static let onlyPause = regex(#"^[,;:]\z"#)

    /// The text with a full stop when it ends without a mark: before one the voice lets the last syllable fall, without
    /// one the audio breaks off. A face or sign after the last word ("see you :)") is no mark; a comma or colon is.
    public static func finished(_ text: String) -> String {
        let body = replace(trailingSpace, in: text, with: "")
        guard !body.isEmpty else { return text }
        let last = split(body, at: spaces).last ?? body
        let marked = matches(letterOrDigit, last) ? matches(lastMarked, last) : matches(anyStop, last) || matches(onlyPause, last)
        return marked ? text : "\(body)."
    }

    private static let codeBlocks = regex(#"```[\s\S]*?(?:```|\z)"#)
    private static let tableRows = regex(#"^\s*\|.*\|\s*$"#, .anchorsMatchLines)
    private static let images = regex(#"!\[[^\]]*\]\([^)]*\)"#)
    private static let links = regex(#"\[([^\]]+)\]\([^)]*\)"#)
    private static let tags = regex(#"<[^>\n]+>"#)
    private static let inlineCode = regex(#"`([^`]*)`"#)
    private static let headings = regex(#"^\s{0,3}#{1,6}\s+(.*)$"#, .anchorsMatchLines)
    private static let listItems = regex(#"^\s*(?:[-*+]|[0-9]+[.)])\s+(.*)$"#, .anchorsMatchLines)
    private static let quotes = regex(#"^\s*>\s?"#, .anchorsMatchLines)
    private static let emphasis = regex(#"(\*\*|__|\*|_|~~)(?=\S)([^*_~\n]+?)\1"#)
    private static let addresses = regex(#"https?://\S+"#)
    private static let runs = regex(#"[ \t]+"#)
    private static let blankLines = regex(#"\n{2,}"#)

    /// What of a reply's Markdown can be read aloud: code, tables, images, and UI cards are left out, links read as their
    /// text, and the marks around words go.
    public static func speakable(_ markdown: String) -> String {
        var text = markdown
        // Skip regex passes whose trigger tokens don't appear in plain prose.
        if text.contains("```") { text = replace(codeBlocks, in: text, with: " ") }
        if text.contains("|") { text = replace(tableRows, in: text, with: " ") }
        if text.contains("![") { text = replace(images, in: text, with: " ") }
        if text.contains("[") { text = replace(links, in: text, with: "$1") }
        if text.contains("<") { text = replace(tags, in: text, with: " ") }
        if text.contains("`") { text = replace(inlineCode, in: text, with: "$1") }
        if text.contains("#") { text = replace(headings, in: text, with: "$1.") }
        text = replace(listItems, in: text) { groups in finished(groups[1]) }
        if text.contains(">") { text = replace(quotes, in: text, with: "") }
        if text.contains("*") || text.contains("_") || text.contains("~") { text = replace(emphasis, in: text, with: "$2") }
        if text.contains("http") { text = replace(addresses, in: text, with: "a link") }
        text = replace(runs, in: text, with: " ")
        if text.contains("\n\n") { text = replace(blankLines, in: text, with: "\n") }
        return trim(text)
    }

    private static let wordPattern = regex(#"[\p{L}\p{N}']+"#)

    /// The words of what was heard or said, lowercased, for telling the speaker's echo from you.
    public static func words(_ text: String) -> [String] {
        let lower = text.lowercased()
        let source = lower as NSString
        return wordPattern.matches(in: lower, range: NSRange(location: 0, length: source.length)).map { source.substring(with: $0.range) }
    }

    // MARK: Turn-taking (`END_OF_TURN_MS`, `trailsOff` in apps/web/src/shared/voice.ts)

    /// How long after your last new words a pause counts as the end of what you're saying.
    public static let endOfTurn: Duration = .milliseconds(1_200)
    /// The same, when your words so far trail off mid-thought ("and", "the", "um", a comma): you're probably going on.
    public static let trailingEndOfTurn: Duration = .milliseconds(2_200)

    /// Words a thought rarely ends on: after one of these, a pause is a breath or a search for the next word.
    private static let trailingWords: Set<String> = [
        "a", "an", "the",
        "and", "but", "or", "nor", "so", "because", "cause", "cuz", "if", "although", "though", "unless", "whether", "while",
        "whereas", "than", "plus", "also", "as",
        "of", "to", "for", "with", "into", "onto", "from", "in", "at", "about",
        "my", "your", "our", "their", "i",
        "um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "hmm", "like", "just",
        "gonna", "wanna", "gotta"
    ]
    private static let closers: Set<Character> = ["\"", "'", "\u{201D}", "\u{2019}", "\u{00BB}", ")", "]", "}"]

    /// Whether what you've said so far stops mid-thought: on a comma or dash, an ellipsis, or a word like "and" or "the".
    public static func trailsOff(_ text: String) -> Bool {
        var body = Substring(text)
        while let last = body.last, last.isWhitespace || closers.contains(last) { body.removeLast() }
        guard let last = body.last else { return false }
        if body.hasSuffix("...") || last == "\u{2026}" { return true }
        if ",;:\u{2014}\u{2013}-".contains(last) { return true }
        if ".!?".contains(last) { return false }
        guard let word = words(String(body)).last else { return false }
        return trailingWords.contains(word)
    }

    /// How long a pause after `text` (what you've said so far) has to be before it's sent.
    public static func endOfTurnDelay(_ text: String) -> Duration { trailsOff(text) ? trailingEndOfTurn : endOfTurn }

    // MARK: Phrases (`SHORT_PHRASE_WORDS` in apps/web/src/shared/voice.ts)

    /// A spoken phrase with fewer words than this is held a moment so it's read together with the next one: Reverb-TTS
    /// reads "Got it." alone slowly and oddly, and "Got it. Here's what I found." naturally.
    public static let shortPhraseWords = 4
    /// How long a short phrase waits for the next one before it's read on its own.
    public static let shortPhraseHold: Duration = .milliseconds(600)

    public static func isShortPhrase(_ text: String) -> Bool { words(text).count < shortPhraseWords }

    private static let normalizationAbbreviation = regex(#"(?:^|\s)(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|no|inc|ltd|co|e\.g|i\.e|a\.m|p\.m)\."#, .caseInsensitive)

    /// Whether `text` contains digits, currency/unit symbols, acronyms, or abbreviations that Verbalis should normalize.
    /// Plain conversational prose skips the `/api/voice/prepare` network round-trip for instant on-device TTS startup.
    public static func needsNormalization(_ text: String) -> Bool {
        if text.unicodeScalars.contains(where: { (48...57).contains($0.value) || "$€£¥¢%°+&@#/=×÷±".unicodeScalars.contains($0) }) {
            return true
        }
        // Check for >= 2 consecutive ASCII uppercase letters (e.g. API, USD, CEO).
        var upperRun = 0
        for scalar in text.unicodeScalars {
            if (65...90).contains(scalar.value) {
                upperRun += 1
                if upperRun >= 2 { return true }
            } else {
                upperRun = 0
            }
        }
        return matches(normalizationAbbreviation, text)
    }

    // MARK: JavaScript's string methods

    static func trim(_ text: String) -> String { replace(edges, in: text, with: "") }

    private static func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    /// `String.prototype.split` with a pattern that has no groups.
    private static func split(_ text: String, at regex: NSRegularExpression) -> [String] {
        let source = text as NSString
        var pieces: [String] = []
        var start = 0
        for match in regex.matches(in: text, range: NSRange(location: 0, length: source.length)) where match.range.length > 0 {
            pieces.append(source.substring(with: NSRange(location: start, length: match.range.location - start)))
            start = match.range.location + match.range.length
        }
        pieces.append(source.substring(from: start))
        return pieces
    }

    private static func replace(_ regex: NSRegularExpression, in text: String, with template: String) -> String {
        regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: template)
    }

    /// A replacement worked out from each match's groups (unmatched ones are empty).
    private static func replace(_ regex: NSRegularExpression, in text: String, _ make: ([String]) -> String) -> String {
        let source = text as NSString
        var result = ""
        var start = 0
        for match in regex.matches(in: text, range: NSRange(location: 0, length: source.length)) {
            result += source.substring(with: NSRange(location: start, length: match.range.location - start))
            let groups = (0..<match.numberOfRanges).map { index in
                match.range(at: index).location == NSNotFound ? "" : source.substring(with: match.range(at: index))
            }
            result += make(groups)
            start = match.range.location + match.range.length
        }
        return result + source.substring(from: start)
    }

    /// A–Z to a–z only (as the web's case-insensitive ABBREVIATIONS reads letters).
    private static func asciiLowercased(_ text: String) -> String {
        String(String.UnicodeScalarView(text.unicodeScalars.map { (65...90).contains($0.value) ? Unicode.Scalar($0.value + 32)! : $0 }))
    }
}

/// Cuts a reply into sentences while it streams (`sentenceStream`): `take` returns the sentences complete so far that
/// haven't been taken (a sentence is complete once text follows it), `rest` what's left once the reply has ended.
public struct SentenceStream: Sendable {
    private var spoken = 0
    private var last = ""

    public init() {}

    private static func split(_ text: String) -> [String] { VoiceText.sentences(VoiceText.speakable(text)) }

    public mutating func take(_ text: String) -> [String] {
        guard text != last else { return [] }
        last = text
        let all = Self.split(text)
        // The last sentence may still be growing.
        let complete = Array(all.dropLast())
        let fresh = complete.count > spoken ? Array(complete[spoken...]) : []
        spoken = complete.count
        return fresh
    }

    public mutating func rest(_ text: String? = nil) -> [String] {
        let all = Self.split(text ?? last)
        let fresh = all.count > spoken ? Array(all[spoken...]) : []
        spoken += fresh.count
        return fresh
    }
}

/// Streaming phrase splitter for live voice calls (mirrors `phraseStream()` in `apps/web/src/shared/voice.ts`):
/// - Emits a completed sentence as soon as whitespace follows `.`, `!`, `?`, or `…` (without waiting for sentence 2).
/// - Reads sentences whole: Reverb-TTS reads each piece on its own, so a sentence cut into fragments loses its
///   intonation and sounds rushed. Only a long run-on sentence is split, at a clause pause (`,` `;` `:` `—` `–`), once
///   the part before it has reached `firstClauseMin*` (the first phrase of a reply) or `clauseMin*` (later ones).
public struct VoicePhraseStream: Sendable {
    private var lastRaw = ""
    private var emittedText = ""
    private var emittedCount = 0

    public init() {}

    public mutating func take(_ raw: String) -> [String] {
        guard raw != lastRaw else { return [] }
        return run(raw, isFinal: false)
    }

    public mutating func rest(_ raw: String? = nil) -> [String] {
        run(raw ?? lastRaw, isFinal: true)
    }

    private mutating func run(_ raw: String, isFinal: Bool) -> [String] {
        lastRaw = raw
        let hasTrailingBreak = raw.last.map(\.isWhitespace) ?? false
        let clean = VoiceText.speakable(raw)
        guard !clean.isEmpty else { return [] }
        if !clean.hasPrefix(emittedText) {
            let common = String(zip(clean, emittedText).prefix { $0 == $1 }.map(\.0))
            emittedText = common
        }
        var remaining = String(clean.dropFirst(emittedText.count))
        var out: [String] = []
        while !remaining.isEmpty {
            guard let cut = Self.findNextFlush(in: remaining, isFirst: emittedCount == 0, hasTrailingBreak: hasTrailingBreak) else {
                break
            }
            let prefix = String(remaining[..<cut])
            let piece = VoiceText.trim(prefix)
            emittedText += prefix
            remaining = String(remaining[cut...])
            if !piece.isEmpty, !VoiceText.words(piece).isEmpty {
                out.append(piece)
                emittedCount += 1
            }
        }
        if isFinal {
            let tail = VoiceText.trim(remaining)
            emittedText = clean
            if !tail.isEmpty, !VoiceText.words(tail).isEmpty {
                out.append(tail)
                emittedCount += 1
            }
        }
        return out
    }

    private static let closers: Set<Character> = ["\"", "'", "”", "’", ")", "]", "}"]
    private static let sentenceEnds: Set<Character> = [".", "!", "?", "…"]
    private static let clauseEnds: Set<Character> = [",", ";", ":", "—", "–"]
    private static let abbreviationList: Set<String> = [
        "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "st.", "vs.", "etc.",
        "no.", "inc.", "ltd.", "co.", "e.g.", "i.e.", "a.m.", "p.m."
    ]

    private static func isAbbreviationOrDigit(_ candidate: String) -> Bool {
        guard candidate.hasSuffix(".") else { return false }
        let lastWord = candidate.split(whereSeparator: \.isWhitespace).last.map(String.init) ?? candidate
        let lower = lastWord.lowercased()
        if abbreviationList.contains(lower) { return true }
        // Single-letter initial like "J." or numeric prefix like "3."
        if lower.count == 2, let first = lower.first, first.isLetter || first.isNumber { return true }
        if lower.dropLast().allSatisfy(\.isNumber) { return true }
        return false
    }

    public static let firstClauseMinChars = 80
    public static let firstClauseMinWords = 12
    public static let clauseMinChars = 120
    public static let clauseMinWords = 18

    private static func findNextFlush(in text: String, isFirst: Bool, hasTrailingBreak: Bool) -> String.Index? {
        let minClauseWords = isFirst ? firstClauseMinWords : clauseMinWords
        let minClauseChars = isFirst ? firstClauseMinChars : clauseMinChars
        var idx = text.startIndex
        while idx < text.endIndex {
            let ch = text[idx]
            if ch == "\n" {
                let before = VoiceText.trim(String(text[..<idx]))
                let nextIdx = text.index(after: idx)
                let after = VoiceText.trim(String(text[nextIdx...]))
                if !before.isEmpty && !after.isEmpty { return nextIdx }
                idx = nextIdx
                continue
            }
            if sentenceEnds.contains(ch) {
                var end = text.index(after: idx)
                while end < text.endIndex, closers.contains(text[end]) {
                    end = text.index(after: end)
                }
                let followedBySpace = (end < text.endIndex && text[end].isWhitespace) || (end == text.endIndex && hasTrailingBreak)
                if followedBySpace {
                    let candidate = VoiceText.trim(String(text[..<end]))
                    if ch == "." && isAbbreviationOrDigit(candidate) {
                        idx = end
                        continue
                    }
                    if !VoiceText.words(candidate).isEmpty {
                        var next = end
                        while next < text.endIndex, text[next].isWhitespace {
                            next = text.index(after: next)
                        }
                        return next
                    }
                }
                idx = end
                continue
            }
            if clauseEnds.contains(ch) {
                let end = text.index(after: idx)
                if end < text.endIndex, text[end].isWhitespace {
                    var next = end
                    while next < text.endIndex, text[next].isWhitespace {
                        next = text.index(after: next)
                    }
                    if next < text.endIndex {
                        let candidate = VoiceText.trim(String(text[..<end]))
                        if candidate.count >= minClauseChars && VoiceText.words(candidate).count >= minClauseWords {
                            return next
                        }
                    }
                }
                idx = end
                continue
            }
            idx = text.index(after: idx)
        }
        return nil
    }
}
