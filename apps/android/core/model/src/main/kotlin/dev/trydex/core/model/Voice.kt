package dev.trydex.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.Base64

/**
 * Voice calls and voice cloning with Reverb-TTS (https://github.com/software-mansion-labs/Reverb-TTS) and Whisper
 * (mirrors apps/web/src/shared/voice.ts).
 *
 * Each app speaks on-device with Reverb-TTS (297M masked-diffusion TTS + Higgs Audio v2 24 kHz codec, 7 languages,
 * 16 preset voices, plus zero-shot voice cloning). Uploading or recording a 3-20 s clip transcribes/translates it
 * on-device with Whisper and encodes it into compact [8, frames] uint16 codec codes (~4-10 KB), stored in DexAgent
 * and synced across Web, iOS, and Android.
 *
 * The text rules here are the web's, regex for regex (checked by goldens). JavaScript's `\s`, `\b`, `\d`, `^`, `$`
 * and `.` are spelled out, since Java's (and Android's ICU) differ from them.
 */

@Serializable
enum class ReverbLanguage(val id: String, val label: String) {
    @SerialName("en") En("en", "English"),
    @SerialName("de") De("de", "German"),
    @SerialName("es") Es("es", "Spanish"),
    @SerialName("fr") Fr("fr", "French"),
    @SerialName("it") It("it", "Italian"),
    @SerialName("pl") Pl("pl", "Polish"),
    @SerialName("pt") Pt("pt", "Portuguese");

    companion object {
        fun fromId(id: String?): ReverbLanguage? = entries.firstOrNull { it.id == id }
    }
}

data class PresetVoiceInfo(
    val id: String,
    val label: String,
    val language: ReverbLanguage,
    val style: String,
) {
    val voice: Voice get() = Voice(id)
}

/**
 * A voice on calls: one of Reverb-TTS's 16 built-in preset voices, or a user's cloned voice (`custom-...`).
 * Legacy tiny-voca ids (`F2`, `M2`) normalize automatically to `en_female_narrator` and `en_male_narrator_1`.
 */
@JvmInline
value class Voice(val id: String) {
    val isPreset: Boolean get() = PRESET_BY_ID.containsKey(id)
    val isCustom: Boolean get() = isCustomId(id)
    val presetInfo: PresetVoiceInfo? get() = PRESET_BY_ID[id]
    val label: String get() = presetInfo?.label ?: "Cloned voice"
    val language: ReverbLanguage get() = presetInfo?.language ?: ReverbLanguage.En
    val style: String get() = presetInfo?.style ?: "Cloned voice"

    fun label(customVoices: List<CustomVoiceSummary>): String =
        presetInfo?.label ?: customVoices.firstOrNull { it.id == id }?.name ?: "Cloned voice"

    fun language(customVoices: List<CustomVoiceSummary>): ReverbLanguage =
        presetInfo?.language ?: customVoices.firstOrNull { it.id == id }?.language ?: ReverbLanguage.En

    companion object {
        const val CUSTOM_PREFIX = "custom-"

        val EN_FEMALE_NARRATOR = Voice("en_female_narrator")
        val EN_MALE_NARRATOR_1 = Voice("en_male_narrator_1")
        val EN_MALE_NARRATOR_2 = Voice("en_male_narrator_2")
        val EN_FEMALE_WHISPER = Voice("en_female_whisper")
        val EN_MALE_ANGRY = Voice("en_male_angry")
        val DE_FEMALE_STANDARD = Voice("de_female_standard")
        val DE_MALE_STANDARD = Voice("de_male_standard")
        val ES_MALE_STANDARD_1 = Voice("es_male_standard_1")
        val ES_MALE_STANDARD_2 = Voice("es_male_standard_2")
        val FR_FEMALE_STANDARD = Voice("fr_female_standard")
        val FR_MALE_STANDARD = Voice("fr_male_standard")
        val IT_MALE_STANDARD = Voice("it_male_standard")
        val IT_MALE_EXPRESSIVE = Voice("it_male_expressive")
        val PL_MALE_STANDARD = Voice("pl_male_standard")
        val PT_FEMALE_STANDARD = Voice("pt_female_standard")
        val PT_MALE_STANDARD = Voice("pt_male_standard")

        /** Legacy tiny-voca aliases. */
        val F2 = EN_FEMALE_NARRATOR
        val M2 = EN_MALE_NARRATOR_1

        val PRESETS: List<PresetVoiceInfo> = listOf(
            PresetVoiceInfo("en_female_narrator", "Narrator (female)", ReverbLanguage.En, "Clear, warm"),
            PresetVoiceInfo("en_male_narrator_1", "Narrator (male)", ReverbLanguage.En, "Calm, steady"),
            PresetVoiceInfo("en_male_narrator_2", "Storyteller (male)", ReverbLanguage.En, "Deep, expressive"),
            PresetVoiceInfo("en_female_whisper", "Soft (female)", ReverbLanguage.En, "Gentle, close"),
            PresetVoiceInfo("en_male_angry", "Intense (male)", ReverbLanguage.En, "Bold, dramatic"),
            PresetVoiceInfo("de_female_standard", "German (female)", ReverbLanguage.De, "Natural"),
            PresetVoiceInfo("de_male_standard", "German (male)", ReverbLanguage.De, "Natural"),
            PresetVoiceInfo("es_male_standard_1", "Spanish (male 1)", ReverbLanguage.Es, "Natural"),
            PresetVoiceInfo("es_male_standard_2", "Spanish (male 2)", ReverbLanguage.Es, "Warm"),
            PresetVoiceInfo("fr_female_standard", "French (female)", ReverbLanguage.Fr, "Natural"),
            PresetVoiceInfo("fr_male_standard", "French (male)", ReverbLanguage.Fr, "Natural"),
            PresetVoiceInfo("it_male_standard", "Italian (male)", ReverbLanguage.It, "Natural"),
            PresetVoiceInfo("it_male_expressive", "Italian (expressive)", ReverbLanguage.It, "Expressive"),
            PresetVoiceInfo("pl_male_standard", "Polish (male)", ReverbLanguage.Pl, "Natural"),
            PresetVoiceInfo("pt_female_standard", "Portuguese (female)", ReverbLanguage.Pt, "Natural"),
            PresetVoiceInfo("pt_male_standard", "Portuguese (male)", ReverbLanguage.Pt, "Natural"),
        )

        val entries: List<Voice> = PRESETS.map { it.voice }

        private val PRESET_BY_ID: Map<String, PresetVoiceInfo> = PRESETS.associateBy { it.id }

        val LEGACY_MAP: Map<String, String> = mapOf(
            "F2" to "en_female_narrator",
            "M2" to "en_male_narrator_1",
        )

        val DEFAULT_FALLBACKS: List<Voice> = listOf(EN_FEMALE_NARRATOR, EN_MALE_NARRATOR_1)

        fun isPresetId(id: String?): Boolean = id != null && PRESET_BY_ID.containsKey(id)

        fun isCustomId(id: String?): Boolean = id != null && id.startsWith(CUSTOM_PREFIX) && id.length > CUSTOM_PREFIX.length

        /** Normalizes a stored voice id (resolving legacy F2/M2 ids); returns null if unknown. */
        fun normalize(voice: String?, knownCustomIds: Set<String>? = null): String? {
            if (voice.isNullOrEmpty()) return null
            LEGACY_MAP[voice]?.let { return it }
            if (isPresetId(voice)) return voice
            if (isCustomId(voice)) {
                if (knownCustomIds == null || voice in knownCustomIds) return voice
            }
            return null
        }

        fun fromId(id: String?, knownCustomIds: Set<String>? = null): Voice? =
            normalize(id, knownCustomIds)?.let(::Voice)
    }
}

/** Lightweight metadata for a user-cloned voice synced in DexState (no raw codec codes). */
@Serializable
data class CustomVoiceSummary(
    val id: String,
    val name: String = "Cloned voice",
    val language: ReverbLanguage = ReverbLanguage.En,
    val transcript: String = "",
    val frames: Int = 75,
    val speechFrames: Int = frames,
    val duration: Double = frames.toDouble() / VoiceCodec.FRAME_RATE,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
) {
    val voice: Voice get() = Voice(id)
}

/** Full custom cloned voice payload including base64-encoded little-endian uint16[8 * frames] codec codes. */
@Serializable
data class CustomVoiceData(
    val id: String,
    val name: String = "Cloned voice",
    val language: ReverbLanguage = ReverbLanguage.En,
    val transcript: String = "",
    val frames: Int = 75,
    val speechFrames: Int = frames,
    val duration: Double = frames.toDouble() / VoiceCodec.FRAME_RATE,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val codesB64: String = "",
) {
    val summary: CustomVoiceSummary
        get() = CustomVoiceSummary(id, name, language, transcript, frames, speechFrames, duration, createdAt, updatedAt)

    fun toReference(): ReverbVoiceReference = ReverbVoiceReference(
        id = id,
        name = name,
        language = language,
        transcript = transcript,
        frames = frames,
        speechFrames = speechFrames,
        codes = VoiceCodec.decodeCodesB64(codesB64),
    )
}

/** Draft accepted by DexAgent.saveVoice. */
@Serializable
data class CustomVoiceDraft(
    val id: String? = null,
    val name: String,
    val language: ReverbLanguage = ReverbLanguage.En,
    val transcript: String,
    val frames: Int? = null,
    val speechFrames: Int? = null,
    val codesB64: String? = null,
)

/** Resolved voice reference ready for Reverb-TTS synthesis on any platform. */
data class ReverbVoiceReference(
    val id: String,
    val name: String,
    val language: ReverbLanguage,
    val transcript: String,
    val frames: Int,
    val speechFrames: Int = frames,
    /** 8 x frames codebook-major integers in [0, 1024). */
    val codes: IntArray,
) {
    override fun equals(other: Any?): Boolean =
        other is ReverbVoiceReference && id == other.id && name == other.name && language == other.language &&
            transcript == other.transcript && frames == other.frames && speechFrames == other.speechFrames && codes.contentEquals(other.codes)

    override fun hashCode(): Int {
        var result = id.hashCode()
        result = 31 * result + frames
        result = 31 * result + codes.contentHashCode()
        return result
    }
}

/** Constants and compact uint16-LE base64 codec encoding shared with Web and iOS. */
object VoiceCodec {
    const val CODEBOOKS = 8
    const val CODES = 1024
    const val MASK_CODE = 1024L
    const val FRAME_RATE = 25
    const val FRAME_SAMPLES = 960
    const val MIN_SECONDS = 3
    const val MAX_SECONDS = 20
    const val MIN_FRAMES = MIN_SECONDS * FRAME_RATE // 75
    const val MAX_FRAMES = MAX_SECONDS * FRAME_RATE // 500
    const val MAX_NAME_CHARS = 60
    const val MAX_TRANSCRIPT_CHARS = 2_000

    /** Encodes [8 * frames] codec codes (0..1023) into compact base64 little-endian uint16. */
    fun encodeCodesB64(codes: IntArray): String {
        val bytes = ByteArray(codes.size * 2)
        for (i in codes.indices) {
            val v = codes[i] and 0xFFFF
            bytes[i * 2] = (v and 0xFF).toByte()
            bytes[i * 2 + 1] = ((v ushr 8) and 0xFF).toByte()
        }
        return Base64.getEncoder().encodeToString(bytes)
    }

    /** Decodes base64 little-endian uint16 back into IntArray[8 * frames] codec codes. */
    fun decodeCodesB64(b64: String): IntArray {
        val bytes = Base64.getDecoder().decode(b64)
        require(bytes.isNotEmpty() && bytes.size % 2 == 0) { "Invalid voice codec data." }
        val count = bytes.size / 2
        return IntArray(count) { i ->
            val lo = bytes[i * 2].toInt() and 0xFF
            val hi = bytes[i * 2 + 1].toInt() and 0xFF
            lo or (hi shl 8)
        }
    }
}

/** Keys served by Dex's `/api/voice/model/<key>` proxy for Android ExecuTorch models. */
enum class VoiceModelKey(val key: String, val version: String, val approximateBytes: Long) {
    REVERB_VULKAN_INT4("reverb-vulkan-int4.pte", Voices.REVERB_REVISION, 234_000_000L),
    REVERB_XNNPACK_8DA8W("reverb-xnnpack-8da8w.pte", Voices.REVERB_REVISION, 326_000_000L),
    REVERB_CODEC_DECODER_XNNPACK("reverb-codec-decoder-xnnpack-fp16.pte", Voices.REVERB_CODEC_REVISION, 84_000_000L),
    REVERB_CODEC_ENCODER_XNNPACK("reverb-codec-encoder-xnnpack-int8.pte", Voices.REVERB_CODEC_REVISION, 400_000_000L),
    REVERB_TOKENIZER("reverb-tokenizer.json", Voices.REVERB_REVISION, 2_200_000L),
    WHISPER_BASE_VULKAN("whisper-base-vulkan-int8.pte", Voices.WHISPER_REVISION, 206_000_000L),
    WHISPER_BASE_XNNPACK("whisper-base-xnnpack-int8.pte", Voices.WHISPER_REVISION, 267_000_000L),
    WHISPER_TOKENIZER("whisper-tokenizer.json", Voices.WHISPER_REVISION, 2_500_000L),
    // Legacy tiny-voca (kept for backward compatibility with older tests/endpoints).
    LEGACY_TINY_VOCA("model.onnx", Voices.TINY_VOCA_REVISION.take(12), 18_000_000L);
}

/** Whisper task: transcribe in the spoken language or translate into English. */
enum class WhisperTask(val id: String, val label: String) {
    Transcribe("transcribe", "Transcribe"),
    Translate("translate", "Translate to English"),
}

/** Output of on-device Whisper transcription/translation. */
data class WhisperResult(val text: String, val language: ReverbLanguage)

/** Encoded voice ready to save to DexAgent (`saveVoice`). */
data class ClonedVoiceResult(
    val codesB64: String,
    val frames: Int,
    val speechFrames: Int,
    val duration: Double,
    val language: ReverbLanguage,
    val transcript: String,
)

/** Legacy tiny-voca utterance shape (kept for backward compatibility with `/api/voice/phonemes`). */
@Serializable
data class Utterance(val ids: List<Long> = emptyList(), val stress: List<Long> = emptyList(), val phonemes: String = "")

@Serializable
data class SpokenSentence(val text: String = "", val utterances: List<Utterance> = emptyList())

/** Legacy `/api/voice/phonemes` response. */
@Serializable
data class PhonemesResponse(val sentences: List<SpokenSentence> = emptyList())

/** The reply after your latest words, as the chat has it now. `key` changes when a new reply starts. */
data class CallReply(val key: String, val text: String, val done: Boolean)

object Voices {
    const val REVERB_REVISION = "v1.0.0"
    const val REVERB_CODEC_REVISION = "v1.0.0"
    const val WHISPER_REVISION = "v0.11.1"
    const val TINY_VOCA_REVISION = "e5f9b11651a4db525fb207a56a91e4df2d1dd387"

    /** Legacy `v` query string for tiny-voca. */
    val modelVersion: String get() = TINY_VOCA_REVISION.take(12)

    fun modelPath(key: VoiceModelKey) = "/api/voice/model/${key.key}?v=${key.version}"
    fun modelPath(file: String) = "/api/voice/model/$file?v=$modelVersion"
    fun presetVoicePath(id: String) = "/api/voice/preset/$id.json?v=$REVERB_REVISION"
    fun customVoicePath(id: String, updatedAt: Long? = null) =
        if (updatedAt != null && updatedAt > 0) "/api/voice/custom/$id?v=$updatedAt" else "/api/voice/custom/$id"

    /** Reverb-TTS (and Higgs Audio v2) sample rate: 24 kHz mono. */
    const val SAMPLE_RATE = 24_000

    /** Whisper audio input sample rate: 16 kHz mono. */
    const val WHISPER_SAMPLE_RATE = 16_000

    /** The longest text one prepare/phonemes request takes. */
    const val MAX_SPOKEN_CHARS = 4_000

    /** A sidekick, agent, or chat without a voice of its own gets one deterministically from its id. */
    fun voiceOf(id: String, voice: String?, knownCustomIds: Set<String>? = null): Voice {
        Voice.fromId(voice, knownCustomIds)?.let { return it }
        // As JavaScript's `for (const char of id)` with `charCodeAt(0)`: a code point at a time, by its first unit.
        var hash = 0L
        var index = 0
        while (index < id.length) {
            val unit = id[index]
            hash = (hash * 31 + unit.code) and 0xFFFF_FFFFL
            index += if (unit.isHighSurrogate() && index + 1 < id.length && id[index + 1].isLowSurrogate()) 2 else 1
        }
        return Voice.DEFAULT_FALLBACKS[(hash % Voice.DEFAULT_FALLBACKS.size).toInt()]
    }

    fun voiceOf(character: CharacterProfile, knownCustomIds: Set<String>? = null): Voice =
        voiceOf(character.id, character.voice, knownCustomIds)

    fun voiceOf(agent: AgentProfile, defaultVoice: String? = null, knownCustomIds: Set<String>? = null): Voice =
        voiceOf(agent.id, agent.voice ?: defaultVoice, knownCustomIds)

    // ── Text ────────────────────────────────────────────────────────────────

    /** JavaScript's `\s`. */
    private const val WS = """\t\n\u000B\f\r    -     　﻿"""
    /** JavaScript's line terminators, for `^`, `$`, and `.` with the `m` flag. */
    private const val LT = """\n\r  """
    private const val BOL = """(?<![^$LT])"""
    private const val EOL = """(?![^$LT])"""
    private const val DOT = """[^$LT]"""
    /** `\b` before a word character (every use here). */
    private const val WORD_START = """(?<![A-Za-z0-9_])"""

    /** `[A-Za-z]` for each letter: JavaScript's `i` flag without `u` folds ASCII only, which Android's regex doesn't. */
    private fun anyCase(word: String) = word.map { if (it.isLetter()) "[${it.lowercaseChar()}${it.uppercaseChar()}]" else "\\$it" }.joinToString("")

    private val ABBREVIATIONS = Regex(
        "(?:$WORD_START(?:" +
            listOf("mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "no", "inc", "ltd", "co", "e.g", "i.e", "a.m", "p.m").joinToString("|", transform = ::anyCase) +
            ")|$WORD_START[A-Za-z])\\.\\z",
    )
    private val SPACES = Regex("[$WS]+")
    private val SENTENCE_BREAK = Regex("""(?<=[.!?…]["')\]]?)[$WS]+(?=["'(\[]?[A-Z0-9])""")
    private val SAYS_SOMETHING = Regex("""[\p{L}\p{N}]""")

    /** Sentences, without breaking after titles, initials, or inside numbers. */
    fun sentences(text: String): List<String> {
        val parts = mutableListOf<String>()
        var current = ""
        for (piece in jsTrim(SPACES.replace(text, " ")).split(SENTENCE_BREAK)) {
            current = if (current.isNotEmpty()) "$current $piece" else piece
            if (!ABBREVIATIONS.containsMatchIn(current)) {
                parts += current
                current = ""
            }
        }
        if (current.isNotEmpty()) parts += current
        return parts.filter { SAYS_SOMETHING.containsMatchIn(it) }
    }

    private val TRAILING_SPACE = Regex("[$WS]+\\z")
    private val MARKED_WORD = Regex("""[.!?…,;:]["'”’)\]»]*\z""")
    private val STOP = Regex("[.!?…]")
    private val PAUSE = Regex("[,;:]")

    /**
     * The text with a full stop when it ends without a mark: before one the voice lets the last syllable fall, without
     * one the audio breaks off. A face or sign after the last word ("see you :)") is no mark; a comma or colon is.
     */
    fun finished(text: String): String {
        val body = TRAILING_SPACE.replace(text, "")
        if (body.isEmpty()) return text
        val last = body.split(SPACES).last()
        val marked = if (SAYS_SOMETHING.containsMatchIn(last)) MARKED_WORD.containsMatchIn(last) else STOP.containsMatchIn(last) || PAUSE.matches(last)
        return if (marked) text else "$body."
    }

    private val CODE_BLOCK = Regex("```[\\s\\S]*?(```|\\z)")
    private val TABLE_ROW = Regex("""$BOL[$WS]*\|$DOT*\|[$WS]*$EOL""")
    private val IMAGE = Regex("""!\[[^\]]*\]\([^)]*\)""")
    private val LINK = Regex("""\[([^\]]+)\]\([^)]*\)""")
    private val TAG = Regex("""<[^>\n]+>""")
    private val INLINE_CODE = Regex("""`([^`]*)`""")
    private val HEADING = Regex("""$BOL[$WS]{0,3}#{1,6}[$WS]+($DOT*)$EOL""")
    private val LIST_ITEM = Regex("""$BOL[$WS]*(?:[-*+]|[0-9]+[.)])[$WS]+($DOT*)$EOL""")
    private val QUOTE = Regex("""$BOL[$WS]*>[$WS]?""")
    private val EMPHASIS = Regex("""(\*\*|__|\*|_|~~)(?=[^$WS])([^*_~\n]+?)\1""")
    private val URL = Regex("""https?://[^$WS]+""")
    private val RUNS = Regex("[ \\t]+")
    private val BLANK_LINES = Regex("\\n{2,}")

    /**
     * What of a reply's Markdown can be read aloud: code, tables, images, and UI cards are left out, links read as their
     * text, and the marks around words go.
     */
    fun speakable(markdown: String): String {
        var text = markdown
        text = CODE_BLOCK.replace(text, " ")
        text = TABLE_ROW.replace(text, " ")
        text = IMAGE.replace(text, " ")
        text = LINK.replace(text, "$1")
        text = TAG.replace(text, " ")
        text = INLINE_CODE.replace(text, "$1")
        text = HEADING.replace(text, "$1.")
        text = LIST_ITEM.replace(text) { finished(it.groupValues[1]) }
        text = QUOTE.replace(text, "")
        text = EMPHASIS.replace(text, "$2")
        text = URL.replace(text, "a link")
        text = RUNS.replace(text, " ")
        text = BLANK_LINES.replace(text, "\n")
        return jsTrim(text)
    }

    private val EDGES = Regex("^[$WS]+|[$WS]+\\z")
    private fun jsTrim(text: String) = EDGES.replace(text, "")

    /** Words, for telling the speaker's own voice in the microphone apart from yours (call.ts `words`). */
    fun words(text: String): List<String> = WORDS.findAll(text.lowercase()).map { it.value }.toList()
    private val WORDS = Regex("""[\p{L}\p{N}']+""")

    // ── Turn-taking (`END_OF_TURN_MS`, `trailsOff` in apps/web/src/shared/voice.ts) ──

    /** How long after your last new words a pause counts as the end of what you're saying. */
    const val END_OF_TURN_MS = 1_200L
    /** The same, when your words so far trail off mid-thought ("and", "the", "um", a comma): you're probably going on. */
    const val TRAILING_END_OF_TURN_MS = 2_200L

    /** Words a thought rarely ends on: after one of these, a pause is a breath or a search for the next word. */
    private val TRAILING_WORDS = setOf(
        "a", "an", "the",
        "and", "but", "or", "nor", "so", "because", "cause", "cuz", "if", "although", "though", "unless", "whether", "while",
        "whereas", "than", "plus", "also", "as",
        "of", "to", "for", "with", "into", "onto", "from", "in", "at", "about",
        "my", "your", "our", "their", "i",
        "um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "hmm", "like", "just",
        "gonna", "wanna", "gotta",
    )
    private const val CLOSERS = "\"'\u201D\u2019\u00BB)]}"

    /** Whether what you've said so far stops mid-thought: on a comma or dash, an ellipsis, or a word like "and" or "the". */
    fun trailsOff(text: String): Boolean {
        val body = text.trimEnd { it.isWhitespace() || it in CLOSERS }
        val last = body.lastOrNull() ?: return false
        if (body.endsWith("...") || last == '\u2026') return true
        if (last in ",;:\u2014\u2013-") return true
        if (last in ".!?") return false
        return words(body).lastOrNull() in TRAILING_WORDS
    }

    /** How long a pause after [text] (what you've said so far) has to be before it's sent. */
    fun endOfTurnDelay(text: String): Long = if (trailsOff(text)) TRAILING_END_OF_TURN_MS else END_OF_TURN_MS

    // ── Phrases (`SHORT_PHRASE_WORDS` in apps/web/src/shared/voice.ts) ──

    /**
     * A spoken phrase with fewer words than this is held a moment so it's read together with the next one: Reverb-TTS
     * reads "Got it." alone slowly and oddly, and "Got it. Here's what I found." naturally.
     */
    const val SHORT_PHRASE_WORDS = 4
    /** How long a short phrase waits for the next one before it's read on its own. */
    const val SHORT_PHRASE_HOLD_MS = 600L

    fun isShortPhrase(text: String): Boolean = words(text).size < SHORT_PHRASE_WORDS

    private const val NORMALIZATION_SYMBOLS = "${'$'}€£¥¢%°+&@#/=×÷±"
    private val NORMALIZATION_ABBREVIATION = Regex(
        """(?:^|[$WS])(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|no|inc|ltd|co|e\.g|i\.e|a\.m|p\.m)\.""",
        RegexOption.IGNORE_CASE,
    )

    /**
     * Whether [text] contains digits, currency/unit symbols, acronyms, or abbreviations that Verbalis should normalize.
     * Plain conversational prose skips the `/api/voice/prepare` network round-trip for instant on-device TTS startup.
     */
    fun needsNormalization(text: String): Boolean {
        var upperRun = 0
        for (ch in text) {
            if (ch in '0'..'9' || ch in NORMALIZATION_SYMBOLS) return true
            if (ch in 'A'..'Z') {
                upperRun++
                if (upperRun >= 2) return true
            } else {
                upperRun = 0
            }
        }
        return NORMALIZATION_ABBREVIATION.containsMatchIn(text)
    }

    /** The reply after your latest message, as a call reads it: its text so far, and whether it's over (voice-call.tsx). */
    fun latestReply(transcript: TranscriptState): CallReply? {
        var startEntry = 0
        var startMessage = 0
        outer@ for (entryIndex in transcript.entries.indices.reversed()) {
            val entry = transcript.entries[entryIndex]
            if (entry.kind == "pi.reset" || entry.kind == "pi.compaction") continue
            val models = entry.model ?: continue
            for (msgIndex in models.indices.reversed()) {
                if (models[msgIndex] is UserMessage) {
                    startEntry = entryIndex
                    startMessage = msgIndex + 1
                    break@outer
                }
            }
        }
        val messages = ArrayList<AssistantMessage>(4)
        var firstId: String? = null
        var dividerSeen = false
        for (entryIndex in startEntry until transcript.entries.size) {
            val entry = transcript.entries[entryIndex]
            if (entry.kind == "pi.reset" || entry.kind == "pi.compaction") {
                if (messages.isNotEmpty()) { dividerSeen = true; break }
                continue
            }
            val models = entry.model ?: continue
            val from = if (entryIndex == startEntry) startMessage else 0
            for (msgIndex in from until models.size) {
                val msg = models[msgIndex]
                if (msg is AssistantMessage) {
                    if (firstId == null) firstId = "${entry.id}:$msgIndex"
                    messages += msg
                }
            }
        }
        var isStreaming = false
        val streaming = transcript.streaming
        if (streaming != null && !dividerSeen) {
            if (firstId == null) firstId = "streaming"
            messages += streaming
            isStreaming = true
        }
        if (messages.isEmpty()) return null
        val text = messages
            .map { message -> message.content.filterIsInstance<TextBlock>().joinToString("") { it.text } }
            .filter { it.isNotEmpty() }
            .joinToString("\n\n")
        return CallReply(messages.first().timestamp.toString(), text, !transcript.running && !isStreaming)
    }
}

/**
 * Cuts a reply into sentences while it streams: [take] returns the sentences complete so far that haven't been taken
 * (a sentence is complete once text follows it), [rest] what's left once the reply has ended.
 */
class SentenceStream {
    private var spoken = 0
    private var last = ""
    private fun split(text: String) = Voices.sentences(Voices.speakable(text))

    fun take(text: String): List<String> {
        last = text
        val all = split(text)
        // The last sentence may still be growing.
        val complete = all.dropLast(1)
        val fresh = complete.drop(spoken)
        spoken = complete.size
        return fresh
    }

    fun rest(text: String = last): List<String> {
        val fresh = split(text).drop(spoken)
        spoken += fresh.size
        return fresh
    }
}

/**
 * Streaming phrase splitter for live voice calls (mirrors `phraseStream()` in `apps/web/src/shared/voice.ts`
 * and `VoicePhraseStream` in `apps/ios/DexKit/Sources/DexCore/Voice/VoiceText.swift`):
 * - Emits a completed sentence as soon as whitespace follows `.`, `!`, `?`, or `…` (without waiting for sentence 2).
 * - Reads sentences whole: Reverb-TTS reads each piece on its own, so a sentence cut into fragments loses its
 *   intonation and sounds rushed. Only a long run-on sentence is split, at a clause pause (`,` `;` `:` `—` `–`), once
 *   the part before it has reached [FIRST_CLAUSE_MIN_CHARS] (the first phrase of a reply) or [CLAUSE_MIN_CHARS] (later).
 */
class VoicePhraseStream {
    private var lastRaw = ""
    private var emittedText = ""
    private var emittedCount = 0

    fun take(raw: String): List<String> {
        if (raw == lastRaw) return emptyList()
        return run(raw, isFinal = false)
    }

    fun rest(raw: String = lastRaw): List<String> = run(raw, isFinal = true)

    private fun run(raw: String, isFinal: Boolean): List<String> {
        lastRaw = raw
        val hasTrailingBreak = raw.lastOrNull()?.isWhitespace() == true
        val clean = Voices.speakable(raw)
        if (clean.isEmpty()) return emptyList()
        if (!clean.startsWith(emittedText)) {
            var common = 0
            val limit = minOf(clean.length, emittedText.length)
            while (common < limit && clean[common] == emittedText[common]) common++
            emittedText = clean.substring(0, common)
        }
        var remaining = clean.substring(emittedText.length)
        val out = mutableListOf<String>()
        while (remaining.isNotEmpty()) {
            val cut = findNextFlush(remaining, isFirst = emittedCount == 0, hasTrailingBreak = hasTrailingBreak)
                ?: break
            val prefix = remaining.substring(0, cut)
            val piece = prefix.trim()
            emittedText += prefix
            remaining = remaining.substring(cut)
            if (piece.isNotEmpty() && Voices.words(piece).isNotEmpty()) {
                out += piece
                emittedCount++
            }
        }
        if (isFinal) {
            val tail = remaining.trim()
            emittedText = clean
            if (tail.isNotEmpty() && Voices.words(tail).isNotEmpty()) {
                out += tail
                emittedCount++
            }
        }
        return out
    }

    companion object {
        private const val CLOSERS = "\"'”’)]}"
        private const val SENTENCE_ENDS = ".!?…"
        private const val CLAUSE_ENDS = ",;:—–"
        private val ABBREVIATIONS = setOf(
            "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "st.", "vs.", "etc.",
            "no.", "inc.", "ltd.", "co.", "e.g.", "i.e.", "a.m.", "p.m.",
        )

        private fun isAbbreviationOrDigit(candidate: String): Boolean {
            if (!candidate.endsWith('.')) return false
            val lastWord = candidate.substringAfterLast(' ').substringAfterLast('\n').lowercase()
            if (lastWord in ABBREVIATIONS) return true
            if (lastWord.length == 2 && (lastWord[0].isLetter() || lastWord[0].isDigit())) return true
            val stem = lastWord.dropLast(1)
            if (stem.isNotEmpty() && stem.all { it.isDigit() }) return true
            return false
        }

        const val FIRST_CLAUSE_MIN_CHARS = 80
        const val FIRST_CLAUSE_MIN_WORDS = 12
        const val CLAUSE_MIN_CHARS = 120
        const val CLAUSE_MIN_WORDS = 18

        private fun findNextFlush(text: String, isFirst: Boolean, hasTrailingBreak: Boolean): Int? {
            val minClauseWords = if (isFirst) FIRST_CLAUSE_MIN_WORDS else CLAUSE_MIN_WORDS
            val minClauseChars = if (isFirst) FIRST_CLAUSE_MIN_CHARS else CLAUSE_MIN_CHARS
            var i = 0
            val n = text.length
            while (i < n) {
                val ch = text[i]
                if (ch == '\n') {
                    val before = text.substring(0, i).trim()
                    val after = text.substring(i + 1).trim()
                    if (before.isNotEmpty() && after.isNotEmpty()) return i + 1
                    i++
                    continue
                }
                if (ch in SENTENCE_ENDS) {
                    var end = i + 1
                    while (end < n && text[end] in CLOSERS) end++
                    val followedBySpace = (end < n && text[end].isWhitespace()) || (end == n && hasTrailingBreak)
                    if (followedBySpace) {
                        val candidate = text.substring(0, end).trim()
                        if (ch == '.' && isAbbreviationOrDigit(candidate)) {
                            i = end
                            continue
                        }
                        if (Voices.words(candidate).isNotEmpty()) {
                            var next = end
                            while (next < n && text[next].isWhitespace()) next++
                            return next
                        }
                    }
                    i = end
                    continue
                }
                if (ch in CLAUSE_ENDS) {
                    val end = i + 1
                    if (end < n && text[end].isWhitespace()) {
                        var next = end
                        while (next < n && text[next].isWhitespace()) next++
                        if (next < n) {
                            val candidate = text.substring(0, end).trim()
                            if (candidate.length >= minClauseChars && Voices.words(candidate).size >= minClauseWords) {
                                return next
                            }
                        }
                    }
                    i = end
                    continue
                }
                i++
            }
            return null
        }
    }
}
