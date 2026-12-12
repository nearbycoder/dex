import Foundation

// Voice calls and voice cloning with Reverb-TTS (https://github.com/software-mansion-labs/Reverb-TTS) and Whisper
// (mirrors apps/web/src/shared/voice.ts). Each app runs Reverb-TTS + Higgs Audio v2 24 kHz codec on-device
// (XNNPACK + CoreML via ExecuTorch on iOS/macOS), with on-demand model downloads proxied through Dex (/api/voice/model/<key>).
// Cloned voices are encoded on-device into compact [8, frames] uint16 codec codes (~4-10 KB), stored in DexAgent,
// and synced across Web, iOS, and Android.
//
// The text rules are the web's regular expressions, run with NSRegularExpression (UTF-16, like JavaScript's strings).
// Where ICU reads a pattern differently from JavaScript, it's spelled out: `\s` as JavaScript's whitespace, `\b` as an
// ASCII word's start, `\d` as ASCII digits, the end of the text as `\z`, and a line's start and end (`^`, `$`, and `.`
// with the `m` flag) as JavaScript's line ends. The streams count, compare, and cut UTF-16 units, as the web does.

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
    /// Where one sentence ends and the next begins: after `.!?…` and a closing quote or bracket, before a capital or a
    /// digit in any script, after any opening quotes, brackets, `¿` `¡`, or inline marks that may yet go ("Hi. **Bold**").
    private static let boundary = regex(##"(?<=[.!?…]["'”’)\]}]?)\s+(?=[*_~`"'“‘(\[¿¡]*[\p{Lu}\p{N}])"##)
    /// Titles and Latin abbreviations, whose full stop ends no sentence ("Dr.", "e.g.").
    private static let abbreviations = ["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "inc", "ltd", "co", "e.g", "i.e", "a.m", "p.m"]
    /// Titles and Latin abbreviations ("Dr.", "e.g."), matched against the text with A–Z lowered (the web's `i` flag),
    /// and its `\b` as "no ASCII word character before".
    private static let abbreviation = regex(##"(?<![A-Za-z0-9_])(?:\##(abbreviations.joined(separator: "|").replacingOccurrences(of: ".", with: #"\."#)))\.\z"##)
    /// An initial ("J.", "É."): a capital letter on its own.
    private static let initial = regex(#"(?<![\p{L}\p{N}_])\p{Lu}\.\z"#)
    /// "No." (lowered as above) is the number sign before a number ("No. 5") and otherwise the word ("No. It's sunny.").
    private static let numberSign = regex(#"(?<![A-Za-z0-9_])no\.\z"#)
    /// Inline marks before a word, which may yet turn out to be emphasis or code ("No. **5**").
    private static let leadingMarks = Set("*_~`".utf16)
    private static let letterOrDigit = regex(#"[\p{L}\p{N}]"#)

    /// Whether the full stop that ends `before` is a title's, a Latin abbreviation's, or an initial's, whatever follows.
    static func endsInAbbreviation(_ before: String) -> Bool {
        matches(abbreviation, asciiLowercased(before)) || matches(initial, before)
    }

    /// Whether the full stop that ends `before` belongs to an abbreviation rather than ending a sentence, given the text
    /// after it (empty when that hasn't come yet).
    static func abbreviated(_ before: String, _ after: some Collection<UInt16>) -> Bool {
        if endsInAbbreviation(before) { return true }
        guard matches(numberSign, asciiLowercased(before)) else { return false }
        guard let next = after.first(where: { !leadingMarks.contains($0) }) else { return true }
        return (0x30...0x39).contains(next)
    }

    /// Sentences, without breaking after titles, initials, or inside numbers. A sentence starts with a capital letter or
    /// a digit in any script ("Élise", "¿Qué"), and "No." ends one unless a number follows.
    public static func sentences(_ text: String) -> [String] {
        let pieces = split(trim(replace(spaces, in: text, with: " ")), at: boundary)
        var parts: [String] = []
        var current = ""
        for (index, piece) in pieces.enumerated() {
            current = current.isEmpty ? piece : "\(current) \(piece)"
            if !abbreviated(current, index + 1 < pieces.count ? pieces[index + 1].utf16 : "".utf16) {
                parts.append(current)
                current = ""
            }
        }
        if !current.isEmpty { parts.append(current) }
        return parts.filter(hasLetterOrDigit)
    }

    private static let trailingSpace = regex(#"\s+\z"#)
    private static let lastMarked = regex(##"[.!?…,;:]["'”’)\]»*_~`]*\z"##)
    private static let anyStop = regex(#"[.!?…]"#)
    private static let onlyPause = regex(#"^[,;:]\z"#)

    /// The text with a full stop when it ends without a mark: before one the voice lets the last syllable fall, without
    /// one the audio breaks off. A face or sign after the last word ("see you :)") is no mark; a comma or colon is.
    public static func finished(_ text: String) -> String {
        let body = replace(trailingSpace, in: text, with: "")
        guard !body.isEmpty else { return text }
        let last = split(body, at: spaces).last ?? body
        let marked = hasLetterOrDigit(last) ? matches(lastMarked, last) : matches(anyStop, last) || matches(onlyPause, last)
        return marked ? text : "\(body)."
    }

    // Inline Markdown (links, images, tags, code, emphasis) never spans the end of a line or a sentence: a mark from
    // `.!?…`, the closing quotes and brackets after it, and a space. Nor does what its marks enclose start with a space
    // or with closers and a space, so taking the marks away can't make a sentence end where there was none ("x.`) y`").
    // So no text before a sentence's end can change as more of a reply streams in, and a stray `*` or backtick can't
    // swallow the sentences after it. The `(?!…)` guards step over other inline marks after the stop too ("[see *this.*
    // now](x)"), since a later step takes those away. JavaScript's `.` is `[^\n\r\u2028\u2029]` and its `^` and `$`
    // (with the `m` flag) are the lookarounds around it: ICU also ends lines at `\v`, `\f`, and U+0085.
    //
    // They step over the full stop of a title, a Latin abbreviation, or an initial too ("**Dr. Smith**"), which
    // `abbreviated` decides from the text before it, so it ends no sentence however the reply goes on. Not "No.", which
    // depends on what follows, nor a stop with a closer after it ("(Dr.) Next"), which ends a sentence anyway. And the
    // word must stay a word of its own whatever marks go: it follows the start or a character that can't join it to the
    // word before, past any marks that may yet go (`*~`[`). A `_` that stays is a word's character, and a link's `)`
    // goes with the link ("[a](u)Dr." reads "aDr."). Nor is half of a surrogate pair such a character: Java's lookbehind
    // may start between the halves of a letter ("𝐀*Dr.").
    /// `abbreviations` in any case, a letter at a time (`[dD][rR]`), as the web spells them.
    private static let anyCaseAbbreviations = abbreviations.map { word in
        word.map { letter in letter == "." ? #"\."# : "[\(letter)\(letter.uppercased())]" }.joined()
    }.joined(separator: "|")
    /// A title's, a Latin abbreviation's, or an initial's full stop that the guards step over, as above.
    private static let abbreviationStop = ##"(?:^|[^\p{L}\p{N}\p{Cs}_)*~`\[])[*~`\[]{0,4}(?:\##(anyCaseAbbreviations)|\p{Lu})\."##
    /// Not a sentence's end: a mark from `.!?…` (but an abbreviation's stop), closing quotes, brackets, or `marks`, a space.
    private static func noEnd(_ marks: String) -> String {
        ##"(?![!?…]["'”’)\]}\##(marks)]*\s|\.(?:(?<!\##(abbreviationStop))["'”’)\]}\##(marks)]*|[\##(marks)]*["'”’)\]}]["'”’)\]}\##(marks)]*)\s)"##
    }
    /// Not closing quotes, brackets, or `marks` and then a space: what inline Markdown's marks enclose doesn't start so.
    private static func noSpace(_ marks: String) -> String { ##"(?!["'”’)\]}\##(marks)]*\s)"## }
    private static let inlineMarks = "*_~`"
    private static let codeBlocks = regex(#"```[\s\S]*?(?:```|\z)"#)
    private static let tableRows = regex(#"(?<![^\n\r\u2028\u2029])\s*\|[^\n\r\u2028\u2029]*\|\s*(?![^\n\r\u2028\u2029])"#)
    private static let images = regex(##"!\[(?:\##(noEnd(inlineMarks))[^\]\n<>])*\]\((?:\##(noEnd(inlineMarks))[^)\n<>])*\)"##)
    private static let links = regex(##"\[\##(noSpace(inlineMarks))((?:\##(noEnd(inlineMarks))[^\]\n<>])+)\]\((?:\##(noEnd(inlineMarks))[^)\n<>])*\)"##)
    /// An HTML tag starts with a letter (`<b>`, `</p>`, `<Card …/>`), so "a < b … c > d" isn't one.
    private static let tags = regex(##"</?[A-Za-z](?:\##(noEnd(inlineMarks))[^<>\n])*>"##)
    private static let inlineCode = regex(##"`\##(noSpace("*_~"))((?:\##(noEnd("*_~"))[^`\n])*)`"##)
    private static let headings = regex(#"(?<![^\n\r\u2028\u2029])[ \t]{0,3}#{1,6}[ \t]+([^\n\r\u2028\u2029]*)(?![^\n\r\u2028\u2029])"#)
    private static let listItems = regex(#"(?<![^\n\r\u2028\u2029])[ \t]*(?:[-*+]|[0-9]+[.)])[ \t]+([^\n\r\u2028\u2029]*)(?![^\n\r\u2028\u2029])"#)
    private static let listTrigger = regex(#"(?:^|\n)[ \t]*(?:[-*+]|[0-9]+[.)])[ \t]"#)
    private static let quotes = regex(#"(?<![^\n\r\u2028\u2029])\s*>\s?"#)
    /// `*a*`, `**a**`, `~~a~~` anywhere; `_a_` and `__a__` only around words, so snake_case and `get_user` keep theirs.
    private static let emphasis = regex(
        ##"(?<![\p{L}\p{N}_])(__|_)\##(noSpace("`"))((?:\##(noEnd("`"))[^*_~\n])+?)\1(?![\p{L}\p{N}_])"##
            + ##"|(\*\*|\*|~~)\##(noSpace("`"))((?:\##(noEnd("`"))[^*_~\n])+?)\3"##
    )
    private static let addresses = regex(#"https?://\S+"#)
    private static let runs = regex(#"[ \t]+"#)
    private static let blankLines = regex(#"\n{2,}"#)

    /// What of a reply's Markdown can be read aloud: code, tables, images, and UI cards are left out, links read as their
    /// text, and the marks around words go. As in Markdown, a line's own marks (a heading's, a list item's, a quote's) are
    /// read from the line as written, before what's inside it, so taking away an image or tag can't make one.
    public static func speakable(_ markdown: String) -> String {
        var text = markdown
        // Skip regex passes whose trigger tokens don't appear in plain prose.
        if includes(text, "```") { text = replace(codeBlocks, in: text, with: " ") }
        if includes(text, "|") { text = replace(tableRows, in: text, with: " ") }
        if includes(text, "#") { text = replace(headings, in: text, with: "$1.") }
        if matches(listTrigger, text) { text = replace(listItems, in: text) { groups in finished(groups[1]) } }
        if includes(text, ">") { text = replace(quotes, in: text, with: "") }
        if includes(text, "![") { text = replace(images, in: text, with: " ") }
        if includes(text, "](") { text = replace(links, in: text, with: "$1") }
        if includes(text, "<") { text = replace(tags, in: text, with: " ") }
        if includes(text, "`") { text = replace(inlineCode, in: text, with: "$1") }
        if includes(text, "*") || includes(text, "_") || includes(text, "~") {
            // One of the two is the text inside the marks; the other didn't take part.
            text = replace(emphasis, in: text) { groups in groups[2] + groups[4] }
        }
        if includes(text, "http") { text = replace(addresses, in: text, with: "a link") }
        text = replace(runs, in: text, with: " ")
        if includes(text, "\n\n") { text = replace(blankLines, in: text, with: "\n") }
        return trim(text)
    }

    // MARK: Streaming (`speakableSoFar`, `sentenceStream`, `phraseStream` in apps/web/src/shared/voice.ts)

    /// Stands for where a reply so far ends, so what `speakable` adds at a line's end (a heading's or item's stop) is left off.
    private static let endOfSoFar: UInt16 = 0xE000
    /// A line that may yet be a table row, which isn't read.
    private static let tableStart = regex(#"^\s*\|"#)
    /// A line so far that may yet be the mark of a list item or heading ("1.", "-", "##"), which isn't read, also as the
    /// start of a heading's text ("# 1."): `speakable` takes a list item's mark from it too.
    private static let lineMarkStart = regex(#"^[ \t]*(?:#{1,6}[ \t]+)?(?:[-*+]|[0-9]+[.)]?|#{1,6})\z"#)

    /// A reply so far without a code fence that's still open (`speakable` leaves it out anyway, but it would take the end
    /// mark with it), a table row still coming in, or a line that may yet start with a list item's or heading's mark.
    static func settledPart(_ markdown: String) -> String {
        let units = Array(markdown.utf16)
        // Fences pair up as `codeBlocks` takes them; a line break inside one doesn't end the line it's in.
        var open = -1
        var lineStart = 0
        var at = 0
        while at < units.count {
            if UTF16Text.starts(units, with: UTF16Text.fence, at: at) {
                open = open < 0 ? at : -1
                at += 3
            } else {
                if open < 0 && units[at] == UTF16Text.newline { lineStart = at + 1 }
                at += 1
            }
        }
        let text = open < 0 ? units[...] : units[..<open]
        let lastLine = UTF16Text.string(text[lineStart...])
        if matches(tableStart, lastLine) || matches(lineMarkStart, lastLine) { return UTF16Text.string(text[..<lineStart]) }
        return open < 0 ? markdown : UTF16Text.string(text)
    }

    /// What can be read aloud of a reply that is still streaming in. Up to its last sentence end or line break it is the
    /// start of `speakable` of the whole reply, however the reply goes on (inline Markdown never spans one); after that,
    /// the words may still change. A table row still coming in isn't in it, nor the stop `speakable` gives a heading or
    /// list item when its line is over.
    static func speakableSettled(_ settled: String) -> String {
        let clean = Array(speakable(settled + String(decoding: [endOfSoFar], as: UTF16.self)).utf16)
        // An address takes the mark (and a line's stop) with it; it reads "a link" however it goes on.
        let end = clean.lastIndex(of: endOfSoFar) ?? clean.count
        return trim(UTF16Text.string(clean[..<end]))
    }

    public static func speakableSoFar(_ markdown: String) -> String {
        speakableSettled(settledPart(markdown))
    }

    /// The start of the last paragraph of `tail` outside a code fence (-1 if none). Inline Markdown never spans a line
    /// and line rules start at one, so Markdown before and after it cleans the same as the whole.
    static func lastParagraphStart(_ tail: [UInt16]) -> Int {
        var inFence = false
        var best = -1
        var at = 0
        while at < tail.count {
            if UTF16Text.starts(tail, with: UTF16Text.fence, at: at) {
                inFence.toggle()
                at += 3
            } else if !inFence && tail[at] == UTF16Text.newline && at + 1 < tail.count && tail[at + 1] == UTF16Text.newline {
                var next = at + 2
                while next < tail.count && tail[next] == UTF16Text.newline { next += 1 }
                if next < tail.count { best = next }
                at = next
            } else {
                at += 1
            }
        }
        return best
    }

    /// Marks of inline Markdown, which more of a reply may still pair up differently.
    private static let openMarks = Set("*_~`<[".utf16)
    /// Closing quotes and brackets: a stop before one ends a sentence, after an abbreviation too.
    private static let sentenceClosers = Set("\"'”’)]}".utf16)
    /// What may stand between a sentence's last mark and the space after it: closing quotes and brackets, inline marks.
    private static let afterSentenceMark = Set("\"'”’)]}*_~`".utf16)

    /// Whether the full stop at `stop` of a reply's Markdown may be one that inline Markdown's guards step over: after a
    /// title, a Latin abbreviation, or an initial, as written or once a code span or link that ends at it goes ("`Dr`.",
    /// "[Dr](u)."). What comes before the word may change too, so this doesn't ask that it can't join the word before.
    private static func mayBeAbbreviationStop(_ units: [UInt16], _ stop: Int) -> Bool {
        // A backtick or a link's `)`.
        if stop > 0 && (units[stop - 1] == 0x60 || units[stop - 1] == 0x29) { return true }
        // Enough for the longest ("prof.") and what's before it.
        return endsInAbbreviation(UTF16Text.string(units[max(0, stop - 5)...stop]))
    }

    /// Whether the last sentence of a reply so far (after its last sentence end or line break) has inline Markdown in it.
    /// More of the reply may still pair its marks up differently (a `*` an image takes, a backtick that opens a fence), and
    /// change the words before a clause pause in it; a sentence end or a line break bounds them. An abbreviation's stop
    /// doesn't ("**See Dr. Smith, who …").
    static func lastSentenceHasMarks(_ markdown: String) -> Bool {
        let units = Array(markdown.utf16)
        var at = units.count - 1
        while at >= 0 {
            let unit = units[at]
            if unit == UTF16Text.newline { return false }
            if UTF16Text.isSpace(unit) {
                var before = at - 1
                var closed = false
                while before >= 0 && afterSentenceMark.contains(units[before]) {
                    closed = closed || sentenceClosers.contains(units[before])
                    before -= 1
                }
                if before >= 0 && UTF16Text.sentenceEnds.contains(units[before])
                    && (units[before] != UTF16Text.fullStop || closed || !mayBeAbbreviationStop(units, before)) {
                    return false
                }
            } else if openMarks.contains(unit) {
                return true
            }
            at -= 1
        }
        return false
    }

    static func hasLetterOrDigit(_ text: String) -> Bool { matches(letterOrDigit, text) }

    /// How many words `text` has as it's written (lowercasing may split one: "İ").
    static func wordCount(_ text: String) -> Int {
        wordPattern.numberOfMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length))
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

    private static let normalizationSymbols = Set("$€£¥¢%°+&@#/=×÷±".unicodeScalars)

    /// Whether `text` contains digits, currency/unit symbols, acronyms, or abbreviations that Verbalis should normalize.
    /// Plain conversational prose skips the `/api/voice/prepare` network round-trip for instant on-device TTS startup.
    public static func needsNormalization(_ text: String) -> Bool {
        var upperRun = 0
        for scalar in text.unicodeScalars {
            let v = scalar.value
            if (48...57).contains(v) || normalizationSymbols.contains(scalar) {
                return true
            }
            if (65...90).contains(v) {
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

    /// `String.prototype.includes`: UTF-16 units as they are (`String.contains` compares characters).
    private static func includes(_ text: String, _ part: String) -> Bool {
        (text as NSString).range(of: part, options: .literal).location != NSNotFound
    }
}

/// JavaScript's strings, for the streams: UTF-16 code units, compared and cut as they are. (`String` compares and cuts
/// characters, so "e" and "e\u{301}" are one character, and a precomposed "é" equals "e\u{301}".)
private enum UTF16Text {
    static let newline: UInt16 = 0x0A
    static let fullStop: UInt16 = 0x2E
    static let fence = Array("```".utf16)
    static let sentenceEnds = Set(".!?…".utf16)

    /// JavaScript's `\s`, which `trim` takes too.
    static func isSpace(_ unit: UInt16) -> Bool {
        switch unit {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
        default: false
        }
    }

    static func string(_ units: some Collection<UInt16>) -> String { String(decoding: units, as: UTF16.self) }

    /// `startsWith(part, offset)`.
    static func starts(_ units: [UInt16], with part: [UInt16], at offset: Int) -> Bool {
        guard offset >= 0, offset + part.count <= units.count else { return false }
        return units[offset..<(offset + part.count)].elementsEqual(part)
    }

    static func trimmed(_ units: ArraySlice<UInt16>) -> ArraySlice<UInt16> {
        guard let first = units.firstIndex(where: { !isSpace($0) }), let last = units.lastIndex(where: { !isSpace($0) }) else { return [] }
        return units[first...last]
    }

    static func trimmedEnd(_ units: [UInt16]) -> [UInt16] {
        guard let last = units.lastIndex(where: { !isSpace($0) }) else { return [] }
        return Array(units[...last])
    }

    static func same(_ one: String, _ other: String) -> Bool { one.utf16.elementsEqual(other.utf16) }
}

/// Cuts a reply into sentences while it streams (`sentenceStream`): `take` returns the sentences complete so far that
/// haven't been taken (a sentence is complete once text follows it), `rest` what's left once the reply has ended.
/// Together they are `sentences(speakable(reply))`, each once. Advances a raw-text commit cursor at paragraph starts
/// so streaming stays O(L) instead of O(L²).
public struct SentenceStream: Sendable {
    private var last: [UInt16] = []
    private var lastText = ""
    private var rawOffset = 0
    private var headAnchor: [UInt16] = []
    private var cutAnchor: [UInt16] = []
    private var lastTail: [UInt16] = []
    private var tailSaid = ""
    private var tailSaidList: [String] = []
    private var committed: [String] = []

    public init() {}

    public mutating func take(_ text: String) -> [String] {
        text.utf16.elementsEqual(last) ? [] : run(text, isFinal: false)
    }

    public mutating func rest(_ text: String? = nil) -> [String] { run(text ?? lastText, isFinal: true) }

    /// The sentences of `list` (all so far) after `prior` (those said, `priorJoined` joined), and what's said after it.
    private static func diff(_ list: [String], _ prior: [String], _ priorJoined: String) -> (next: [String], list: [String], joined: String) {
        if list.isEmpty { return ([], prior, priorJoined) }
        if !prior.isEmpty && list.count >= prior.count && zip(prior, list).allSatisfy({ UTF16Text.same($0, $1) }) {
            return list.count == prior.count ? ([], prior, priorJoined) : (Array(list[prior.count...]), list, list.joined(separator: " "))
        }
        let joined = list.joined(separator: " ")
        let saidLength = priorJoined.utf16.count
        if joined.utf16.count <= saidLength { return ([], prior, priorJoined) }
        if joined.utf16.starts(with: priorJoined.utf16) {
            return (VoiceText.sentences(UTF16Text.string(joined.utf16.dropFirst(saidLength))), list, joined)
        }
        var start = 0
        let next = list.filter { sentence in
            let at = start
            start += sentence.utf16.count + 1
            return at >= saidLength
        }
        return (next, list, joined)
    }

    /// Only lowercase words and light punctuation (`^[a-z ,;:']+$`): what came in can't have ended a sentence.
    private static func lowerOnly(_ units: ArraySlice<UInt16>) -> Bool {
        !units.isEmpty && units.allSatisfy { (0x61...0x7A).contains($0) || [0x20, 0x2C, 0x3B, 0x3A, 0x27].contains($0) }
    }

    private mutating func run(_ text: String, isFinal: Bool) -> [String] {
        let units = Array(text.utf16)
        let appended = units == last || (units.count >= last.count && (rawOffset == 0
            ? units.starts(with: last)
            : units.starts(with: headAnchor) && UTF16Text.starts(units, with: cutAnchor, at: rawOffset - cutAnchor.count)
                && UTF16Text.starts(units, with: lastTail, at: rawOffset)))
        let previousLength = last.count
        last = units
        lastText = text
        // Until the reply is over, only what can't change: the last sentence may still be growing.
        let split = { (markdown: String) -> [String] in
            isFinal ? VoiceText.sentences(VoiceText.speakable(markdown)) : Array(VoiceText.sentences(VoiceText.speakableSoFar(markdown)).dropLast())
        }
        if !appended {
            rawOffset = 0; headAnchor = []; cutAnchor = []; lastTail = units
            let allPrior = committed + tailSaidList
            let res = Self.diff(split(text), allPrior, allPrior.joined(separator: " "))
            committed = []; tailSaidList = res.list; tailSaid = res.joined
            return res.next
        }
        let tail = rawOffset > 0 ? Array(units[rawOffset...]) : units
        lastTail = tail
        if !isFinal && previousLength > 0 && Self.lowerOnly(units[previousLength...]) { return [] }
        let res = Self.diff(split(rawOffset > 0 ? UTF16Text.string(tail) : text), tailSaidList, tailSaid)
        tailSaidList = res.list
        tailSaid = res.joined
        if !res.next.isEmpty && !isFinal && tail.count > 160 {
            let cut = VoiceText.lastParagraphStart(tail)
            if cut > 0 {
                let pre = VoiceText.sentences(VoiceText.speakable(UTF16Text.string(tail[..<cut])))
                if !pre.isEmpty && pre.count <= tailSaidList.count && zip(pre, tailSaidList).allSatisfy({ UTF16Text.same($0, $1) }) {
                    committed += pre
                    if rawOffset == 0 { headAnchor = Array(last.prefix(min(32, cut))) }
                    rawOffset += cut
                    cutAnchor = Array(tail[max(0, cut - 32)..<cut])
                    lastTail = Array(tail[cut...])
                    tailSaidList = Array(tailSaidList.dropFirst(pre.count))
                    tailSaid = tailSaidList.joined(separator: " ")
                }
            }
        }
        return res.next
    }
}

/// Streaming phrase splitter for live voice calls (mirrors `phraseStream()` in `apps/web/src/shared/voice.ts`):
/// - Emits a completed sentence as soon as whitespace follows `.`, `!`, `?`, or `…` (without waiting for sentence 2).
/// - Reads sentences whole: Reverb-TTS reads each piece on its own, so a sentence cut into fragments loses its
///   intonation and sounds rushed. Only a long run-on sentence is split, at a clause pause (`,` `;` `:` `—` `–`), once
///   the part before it has reached `firstClauseMin*` (the first phrase of a reply) or `clauseMin*` (later ones), and
///   while the reply streams in, only when its last sentence has no inline Markdown that may still change.
/// - Reads only what more of the reply can't change (`speakableSoFar`), so together the phrases are
///   `speakable(reply)`, each word once, however the reply arrives.
public struct VoicePhraseStream: Sendable {
    private var lastRaw: [UInt16] = []
    /// Paragraph-level commit cursor so long streaming replies stay O(L) instead of rescanning from index 0 per token.
    private var rawOffset = 0
    private var headAnchor: [UInt16] = []
    private var cutAnchor: [UInt16] = []
    private var lastTail: [UInt16] = []
    /// The cleaned text read so far in the current uncommitted tail, without the space after it.
    private var readText: [UInt16] = []
    private var committedCleanCount = 0
    private var emittedCount = 0

    public init() {}

    public mutating func take(_ raw: String) -> [String] { run(raw, isFinal: false) }

    public mutating func rest(_ raw: String? = nil) -> [String] {
        run(raw ?? UTF16Text.string(lastRaw[...]), isFinal: true)
    }

    private mutating func run(_ rawString: String, isFinal: Bool) -> [String] {
        let raw = Array(rawString.utf16)
        if !isFinal && raw == lastRaw { return [] }
        let appended: Bool
        if raw == lastRaw {
            appended = true
        } else if raw.count >= lastRaw.count {
            if rawOffset == 0 {
                appended = raw.starts(with: lastRaw)
            } else {
                appended = raw.starts(with: headAnchor)
                    && UTF16Text.starts(raw, with: cutAnchor, at: rawOffset - cutAnchor.count)
                    && UTF16Text.starts(raw, with: lastTail, at: rawOffset)
            }
        } else {
            appended = false
        }
        lastRaw = raw
        if !appended && rawOffset > 0 {
            rawOffset = 0
            headAnchor = []
            cutAnchor = []
            lastTail = raw
            let totalRead = committedCleanCount + readText.count
            committedCleanCount = 0
            readText = Array(repeating: 0x20, count: totalRead)
        }
        let tailUnits = rawOffset > 0 ? Array(raw[rawOffset...]) : raw
        lastTail = tailUnits
        let tail = rawOffset > 0 ? UTF16Text.string(tailUnits[...]) : rawString
        let settled = isFinal ? tail : VoiceText.settledPart(tail)
        // What's left off for now (an open code fence, a line that may yet be a table row or a list item) comes after a break.
        let hasTrailingBreak = settled.utf16.count != tailUnits.count || tailUnits.last.map(UTF16Text.isSpace) == true
        let clausesSettled = isFinal || !VoiceText.lastSentenceHasMarks(settled)
        // Skip duplicate settledPart(settled) call by cleaning `settled` directly.
        let clean = Array((isFinal ? VoiceText.speakable(tail) : VoiceText.speakableSettled(settled)).utf16)
        if clean.isEmpty { return [] }
        // What was read stays the start of the text as more streams in, so reading goes on where it stopped. A reply that
        // was rewritten rather than continued isn't read again from where they differ.
        if !clean.starts(with: readText) { readText = Array(clean.prefix(readText.count)) }
        var cursor = readText.count
        var out: [String] = []
        while cursor < clean.count {
            let cut = Self.findNextFlush(clean[cursor...], isFirst: emittedCount == 0, hasTrailingBreak: hasTrailingBreak, clausesSettled: clausesSettled)
            if cut <= 0 { break }
            let slice = clean[cursor..<(cursor + cut)]
            let piece = UTF16Text.string(UTF16Text.trimmed(slice))
            readText.append(contentsOf: slice)
            cursor += cut
            if VoiceText.hasLetterOrDigit(piece) {
                out.append(piece)
                emittedCount += 1
            }
        }
        readText = UTF16Text.trimmedEnd(readText)
        if isFinal {
            let tailPiece = UTF16Text.string(UTF16Text.trimmed(clean[cursor...]))
            readText = clean
            if VoiceText.hasLetterOrDigit(tailPiece) {
                out.append(tailPiece)
                emittedCount += 1
            }
        } else if !out.isEmpty && tailUnits.count > 160 {
            let cut = VoiceText.lastParagraphStart(tailUnits)
            if cut > 0 {
                let preClean = UTF16Text.trimmedEnd(Array(VoiceText.speakable(UTF16Text.string(tailUnits[..<cut])).utf16))
                if !preClean.isEmpty && readText.starts(with: preClean)
                    && (readText.count == preClean.count || UTF16Text.isSpace(readText[preClean.count])) {
                    if rawOffset == 0 { headAnchor = Array(raw.prefix(min(32, cut))) }
                    rawOffset += cut
                    cutAnchor = Array(tailUnits[max(0, cut - 32)..<cut])
                    lastTail = Array(tailUnits[cut...])
                    committedCleanCount += preClean.count + 1
                    var remStart = preClean.count
                    while remStart < readText.count && UTF16Text.isSpace(readText[remStart]) { remStart += 1 }
                    readText = Array(readText[remStart...])
                }
            }
        }
        return out
    }

    private static let closers = Set("\"'”’)]}".utf16)
    private static let clauseEnds = Set(",;:—–".utf16)

    public static let firstClauseMinChars = 80
    public static let firstClauseMinWords = 12
    public static let clauseMinChars = 120
    public static let clauseMinWords = 18

    /// A list item's number ("1."), held for the item it numbers.
    private static func isItemNumber(_ units: ArraySlice<UInt16>) -> Bool {
        units.count >= 2 && units.last == UTF16Text.fullStop && units.dropLast().allSatisfy { (0x30...0x39).contains($0) }
    }

    /// Where the next phrase of `remaining` ends, after the space that follows it (-1 while it may still go on).
    private static func findNextFlush(_ remaining: ArraySlice<UInt16>, isFirst: Bool, hasTrailingBreak: Bool, clausesSettled: Bool) -> Int {
        let minClauseWords = isFirst ? firstClauseMinWords : clauseMinWords
        let minClauseChars = isFirst ? firstClauseMinChars : clauseMinChars
        let base = remaining.startIndex
        let endBound = remaining.endIndex
        for idx in base..<endBound {
            let unit = remaining[idx]
            // A line break with something before and after it.
            if unit == UTF16Text.newline {
                let hasBefore = remaining[base..<idx].contains { !UTF16Text.isSpace($0) }
                if hasBefore && remaining[(idx + 1)..<endBound].contains(where: { !UTF16Text.isSpace($0) }) { return idx - base + 1 }
                continue
            }
            // A sentence's end: `.!?…`, any closing quotes and brackets, and a space (or the break after what's left off).
            if UTF16Text.sentenceEnds.contains(unit) {
                var end = idx + 1
                while end < endBound && closers.contains(remaining[end]) { end += 1 }
                let followedBySpace = (end < endBound && UTF16Text.isSpace(remaining[end])) || (end == endBound && hasTrailingBreak)
                if followedBySpace {
                    let candidate = UTF16Text.trimmed(remaining[base..<end])
                    var next = end
                    while next < endBound && UTF16Text.isSpace(remaining[next]) { next += 1 }
                    let text = UTF16Text.string(candidate)
                    if unit == UTF16Text.fullStop && (VoiceText.abbreviated(text, remaining[next..<endBound]) || isItemNumber(candidate)) { continue }
                    if VoiceText.hasLetterOrDigit(text) { return next - base }
                }
                continue
            }
            // A clause pause with more after it, in a long run-on sentence.
            if clauseEnds.contains(unit) {
                let end = idx + 1
                if end < endBound && UTF16Text.isSpace(remaining[end]) {
                    var next = end
                    while next < endBound && UTF16Text.isSpace(remaining[next]) { next += 1 }
                    if next < endBound {
                        let candidate = UTF16Text.trimmed(remaining[base..<end])
                        if clausesSettled && candidate.count >= minClauseChars
                            && VoiceText.wordCount(UTF16Text.string(candidate)) >= minClauseWords {
                            return next - base
                        }
                    }
                }
            }
        }
        return -1
    }
}
