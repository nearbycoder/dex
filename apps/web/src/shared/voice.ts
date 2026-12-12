/**
 * Voice calls and voice cloning with Reverb-TTS (https://github.com/software-mansion-labs/Reverb-TTS) and Whisper.
 *
 * Each app speaks on-device with Reverb-TTS (297M masked-diffusion TTS + Higgs Audio v2 24 kHz codec, 7 languages,
 * 16 preset voices, plus zero-shot voice cloning from a 3–20 s recording and its transcript). Uploading a voice clip
 * transcribes/translates it on-device with Whisper and encodes it into compact [8, frames] codec codes (~4–10 KB),
 * stored on DexAgent and synced to Web, iOS, and Android so any cloned voice works everywhere.
 *
 * All model files are served through Dex (/api/voice/model/<key>, /api/voice/preset/<name>.json) from pinned
 * Hugging Face revisions so CSP keeps connect-src 'self' and apps download models lazily on demand and cache them.
 */

export const REVERB_LANGUAGES = ["en", "de", "es", "fr", "it", "pl", "pt"] as const
export type ReverbLanguage = (typeof REVERB_LANGUAGES)[number]

export const REVERB_LANGUAGE_LABELS: Record<ReverbLanguage, string> = {
  en: "English",
  de: "German",
  es: "Spanish",
  fr: "French",
  it: "Italian",
  pl: "Polish",
  pt: "Portuguese"
}

export interface PresetVoiceInfo {
  readonly id: PresetVoiceId
  readonly label: string
  readonly language: ReverbLanguage
  readonly style: string
}

/** Reverb-TTS's 16 built-in preset voices (voices/<id>.json on software-mansion/Reverb-TTS). */
export const PRESET_VOICES = [
  "en_female_narrator",
  "en_male_narrator_1",
  "en_male_narrator_2",
  "en_female_whisper",
  "en_male_angry",
  "de_female_standard",
  "de_male_standard",
  "es_male_standard_1",
  "es_male_standard_2",
  "fr_female_standard",
  "fr_male_standard",
  "it_male_standard",
  "it_male_expressive",
  "pl_male_standard",
  "pt_female_standard",
  "pt_male_standard"
] as const

export type PresetVoiceId = (typeof PRESET_VOICES)[number]

/** Backward-compatible alias for preset voice ids (and custom voice ids like `custom-...`). */
export const VOICES = PRESET_VOICES
export type Voice = string

export const PRESET_VOICE_LIST: ReadonlyArray<PresetVoiceInfo> = [
  { id: "en_female_narrator", label: "Narrator (female)", language: "en", style: "Clear, warm" },
  { id: "en_male_narrator_1", label: "Narrator (male)", language: "en", style: "Calm, steady" },
  { id: "en_male_narrator_2", label: "Storyteller (male)", language: "en", style: "Deep, expressive" },
  { id: "en_female_whisper", label: "Soft (female)", language: "en", style: "Gentle, close" },
  { id: "en_male_angry", label: "Intense (male)", language: "en", style: "Bold, dramatic" },
  { id: "de_female_standard", label: "German (female)", language: "de", style: "Natural" },
  { id: "de_male_standard", label: "German (male)", language: "de", style: "Natural" },
  { id: "es_male_standard_1", label: "Spanish (male 1)", language: "es", style: "Natural" },
  { id: "es_male_standard_2", label: "Spanish (male 2)", language: "es", style: "Warm" },
  { id: "fr_female_standard", label: "French (female)", language: "fr", style: "Natural" },
  { id: "fr_male_standard", label: "French (male)", language: "fr", style: "Natural" },
  { id: "it_male_standard", label: "Italian (male)", language: "it", style: "Natural" },
  { id: "it_male_expressive", label: "Italian (expressive)", language: "it", style: "Expressive" },
  { id: "pl_male_standard", label: "Polish (male)", language: "pl", style: "Natural" },
  { id: "pt_female_standard", label: "Portuguese (female)", language: "pt", style: "Natural" },
  { id: "pt_male_standard", label: "Portuguese (male)", language: "pt", style: "Natural" }
]

export const VOICE_LABELS: Readonly<Record<PresetVoiceId, string>> = Object.fromEntries(
  PRESET_VOICE_LIST.map((entry) => [entry.id, entry.label])
) as Record<PresetVoiceId, string>

/** Maps legacy tiny-voca voice ids saved on older sidekicks to Reverb presets. */
export const LEGACY_VOICE_MAP: Readonly<Record<string, PresetVoiceId>> = {
  F2: "en_female_narrator",
  M2: "en_male_narrator_1"
}

/** Default fallback voices picked deterministically from an id when no voice is set. */
const DEFAULT_FALLBACK_VOICES: ReadonlyArray<PresetVoiceId> = ["en_female_narrator", "en_male_narrator_1"]

export const CUSTOM_VOICE_PREFIX = "custom-"

const PRESET_VOICE_SET: ReadonlySet<string> = new Set(PRESET_VOICES)
const REVERB_LANGUAGE_SET: ReadonlySet<string> = new Set(REVERB_LANGUAGES)

export const isPresetVoiceId = (value: string): value is PresetVoiceId => PRESET_VOICE_SET.has(value)

export const isCustomVoiceId = (value: string): boolean =>
  value.startsWith(CUSTOM_VOICE_PREFIX) && value.length > CUSTOM_VOICE_PREFIX.length

export const isReverbLanguage = (value: string): value is ReverbLanguage => REVERB_LANGUAGE_SET.has(value)

/** Normalize a stored voice id (resolving legacy F2/M2 ids); returns null if unknown. */
export const normalizeVoiceId = (
  voice: string | null | undefined,
  knownCustomIds?: ReadonlySet<string>
): string | null => {
  if (!voice) return null
  if (Object.hasOwn(LEGACY_VOICE_MAP, voice)) return LEGACY_VOICE_MAP[voice]!
  if (isPresetVoiceId(voice)) return voice
  if (isCustomVoiceId(voice)) {
    if (!knownCustomIds || knownCustomIds.has(voice)) return voice
  }
  return null
}

/** A sidekick or agent without a voice of their own gets one deterministically from their id. */
export const voiceOf = (
  owner: { readonly id: string; readonly voice?: string | null },
  knownCustomIds?: ReadonlySet<string>
): string => {
  const normalized = normalizeVoiceId(owner.voice, knownCustomIds)
  if (normalized) return normalized
  let hash = 0
  for (const char of owner.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return DEFAULT_FALLBACK_VOICES[hash % DEFAULT_FALLBACK_VOICES.length]!
}

/** Lightweight metadata for a user-cloned voice synced in DexState (no raw codec codes). */
export interface CustomVoiceSummary {
  readonly id: string
  readonly name: string
  readonly language: ReverbLanguage
  readonly transcript: string
  /** Length of the reference clip in codec frames (25 fps, 75..500 = 3..20 s). */
  readonly frames: number
  /** Active speaking frames (excluding silence and long pauses), for pace estimation. */
  readonly speechFrames: number
  /** Duration of the reference clip in seconds. */
  readonly duration: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** Full custom cloned voice payload including base64-encoded little-endian uint16[8 * frames] codec codes. */
export interface CustomVoiceData extends CustomVoiceSummary {
  readonly codesB64: string
}

/** Draft accepted by DexAgent.saveVoice (create new cloned voice or update metadata of an existing one). */
export interface CustomVoiceDraft {
  readonly id?: string
  readonly name: string
  readonly language: ReverbLanguage
  readonly transcript: string
  /** Required when creating a new voice; omitted when updating name/transcript/language of an existing voice. */
  readonly frames?: number
  readonly speechFrames?: number
  readonly codesB64?: string
}

/** Resolved voice reference ready for Reverb-TTS synthesis on any platform. */
export interface ReverbVoiceReference {
  readonly id: string
  readonly name: string
  readonly language: ReverbLanguage
  readonly transcript: string
  readonly frames: number
  readonly speechFrames: number
  /** 8 x frames codebook-major integers in [0, 1024). */
  readonly codes: Int32Array
}

export const REVERB_CODEBOOKS = 8
export const REVERB_CODES = 1024
export const REVERB_FRAME_RATE = 25
export const REVERB_MIN_SECONDS = 3
export const REVERB_MAX_SECONDS = 20
export const REVERB_MIN_FRAMES = REVERB_MIN_SECONDS * REVERB_FRAME_RATE // 75
export const REVERB_MAX_FRAMES = REVERB_MAX_SECONDS * REVERB_FRAME_RATE // 500
export const MAX_VOICE_NAME_CHARS = 60
export const MAX_VOICE_TRANSCRIPT_CHARS = 2_000

/** Encodes [8 * frames] codec codes (0..1023) into compact base64 little-endian uint16. */
export function encodeVoiceCodesB64(codes: ArrayLike<number>): string {
  const bytes = new Uint8Array(codes.length * 2)
  for (let i = 0; i < codes.length; i++) {
    const v = codes[i]! & 0xffff
    bytes[i * 2] = v & 0xff
    bytes[i * 2 + 1] = (v >>> 8) & 0xff
  }
  const chunk = 0x2000
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length))))
  }
  return btoa(parts.join(""))
}

/** Decodes base64 little-endian uint16 back into Int32Array[8 * frames] codec codes. */
export function decodeVoiceCodesB64(b64: string): Int32Array {
  const binary = atob(b64)
  const n = binary.length
  if (n === 0 || (n & 1) !== 0) throw new Error("Invalid voice codec data.")
  const count = n >>> 1
  const out = new Int32Array(count)
  for (let i = 0; i < count; i++) {
    out[i] = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8)
  }
  return out
}

/** Pinned upstream Hugging Face revisions for Reverb-TTS, Higgs Audio v2 codec, Whisper, and legacy tiny-voca. */
export const REVERB_REVISION = "v1.0.0"
export const REVERB_CODEC_RUNNTIME_REVISION = "e0d9ccd2935d7f953764a83b09444dc0677a44a0"
export const REVERB_CODEC_EXECUTORCH_REVISION = "v1.0.0"
export const WHISPER_EXECUTORCH_REVISION = "v0.11.1"
export const WHISPER_ONNX_REVISION = "main"
export const TINY_VOCA_REVISION = "e5f9b11651a4db525fb207a56a91e4df2d1dd387"

/** Keys served by /api/voice/model/<key> (GET, HEAD, and HTTP Range). */
export type VoiceModelKey =
  // Web (ruNNtime WebGPU)
  | "reverb-runntime-int4.safetensors"
  | "reverb-codec-combined.safetensors"
  | "reverb-tokenizer.json"
  // iOS (ExecuTorch MLX + CoreML)
  | "reverb-mlx-int4.pte"
  | "reverb-codec-decoder-coreml-fp16.pte"
  | "reverb-codec-encoder-coreml-int4.pte"
  | "whisper-base-coreml-fp16.pte"
  | "whisper-base-mlx-int8.pte"
  | "whisper-tokenizer.json"
  // Android (ExecuTorch Vulkan + XNNPACK fallback)
  | "reverb-vulkan-int4.pte"
  | "reverb-xnnpack-8da8w.pte"
  | "reverb-codec-decoder-vulkan-fp16.pte"
  | "reverb-codec-decoder-xnnpack-fp16.pte"
  | "reverb-codec-encoder-vulkan-int4.pte"
  | "reverb-codec-encoder-xnnpack-int8.pte"
  | "whisper-base-vulkan-int8.pte"
  | "whisper-base-xnnpack-int8.pte"
  // Legacy tiny-voca (kept for backward compatibility with older app releases)
  | "model.onnx"
  | "config.json"

/** Address of a voice model file served by Dex (authenticated, immutable, supports Range requests). */
export const voiceModelUrl = (key: VoiceModelKey, version = REVERB_REVISION) =>
  `/api/voice/model/${key}?v=${encodeURIComponent(version)}`

/** Address of a preset Reverb voice JSON served by Dex. */
export const presetVoiceUrl = (id: PresetVoiceId) =>
  `/api/voice/preset/${id}.json?v=${encodeURIComponent(REVERB_REVISION)}`

/** Address of a user's custom cloned voice payload served by Dex. */
export const customVoiceUrl = (id: string, updatedAt?: number) =>
  `/api/voice/custom/${encodeURIComponent(id)}${updatedAt ? `?v=${updatedAt}` : ""}`

/** Legacy helper kept for backward compatibility. */
export const modelUrl = (file: "model.onnx" | "config.json") => `/api/voice/model/${file}?v=${TINY_VOCA_REVISION.slice(0, 12)}`

/** Reverb's (and tiny-voca's) audio output sample rate. */
export const VOICE_SAMPLE_RATE = 24_000

/** Whisper's audio input sample rate. */
export const WHISPER_SAMPLE_RATE = 16_000

/** The longest text one phonemes/prepare request takes. */
export const MAX_SPOKEN_CHARS = 4_000

/** Legacy tiny-voca utterance shape (kept for backward compatibility with /api/voice/phonemes). */
export interface Utterance {
  readonly ids: number[]
  readonly stress: number[]
  readonly phonemes: string
}

/** Legacy /api/voice/phonemes response (kept for older released native apps). */
export interface PhonemesResponse {
  readonly sentences: ReadonlyArray<{ readonly text: string; readonly utterances: ReadonlyArray<Utterance> }>
}

/** Titles and Latin abbreviations, whose full stop ends no sentence ("Dr.", "e.g."). */
const ABBREVIATIONS = ["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "inc", "ltd", "co", "e.g", "i.e", "a.m", "p.m"]
/** Titles and Latin abbreviations ("Dr.", "e.g."), in any case. */
const RE_ABBREVIATION = new RegExp(String.raw`\b(?:${ABBREVIATIONS.join("|").replace(/\./g, "\\.")})\.$`, "i")
/** An initial ("J.", "É."): a capital letter on its own. */
const RE_INITIAL = /(?<![\p{L}\p{N}_])\p{Lu}\.$/u
/** "No." is the number sign before a number ("No. 5") and otherwise the word ("No. It's sunny."). */
const RE_NUMBER_SIGN = /\bno\.$/i
/** Inline marks before a word, which may yet turn out to be emphasis or code ("No. **5**"). */
const RE_LEADING_MARKS = /^[*_~`]+/

/** Whether the full stop that ends `before` is a title's, a Latin abbreviation's, or an initial's, whatever follows. */
const endsInAbbreviation = (before: string) => RE_ABBREVIATION.test(before) || RE_INITIAL.test(before)

/**
 * Whether the full stop that ends `before` belongs to an abbreviation rather than ending a sentence, given the text
 * after it (empty when that hasn't come yet).
 */
function abbreviated(before: string, after: string): boolean {
  if (endsInAbbreviation(before)) return true
  if (!RE_NUMBER_SIGN.test(before)) return false
  const next = after.replace(RE_LEADING_MARKS, "")
  return next === "" || /^\d/.test(next)
}

// Inline Markdown (links, images, tags, code, emphasis) never spans the end of a line or a sentence: a mark from
// `.!?…`, the closing quotes and brackets after it, and a space. Nor does what its marks enclose start with a space
// or with closers and a space, so taking the marks away can't make a sentence end where there was none ("x.`) y`").
// So no text before a sentence's end can change as more of a reply streams in, and a stray `*` or backtick can't
// swallow the sentences after it. The `(?!…)` guards step over other inline marks after the stop too ("[see *this.*
// now](x)"), since a later step takes those away.
//
// They step over the full stop of a title, a Latin abbreviation, or an initial too ("**Dr. Smith**"), which
// `abbreviated` decides from the text before it, so it ends no sentence however the reply goes on. Not "No.", which
// depends on what follows, nor a stop with a closer after it ("(Dr.) Next"), which ends a sentence anyway. And the
// word must stay a word of its own whatever marks go: it follows the start or a character that can't join it to the
// word before, past any marks that may yet go (`*~`[`). A `_` that stays is a word's character, and a link's `)`
// goes with the link ("[a](u)Dr." reads "aDr."). Nor is half of a surrogate pair such a character: Java's lookbehind
// may start between the halves of a letter ("𝐀*Dr.").
/** `ABBREVIATIONS` in any case, a letter at a time (`[dD][rR]`): an `i` flag would make `\p{Lu}` match any letter. */
const ANY_CASE_ABBREVIATIONS = ABBREVIATIONS.map((word) =>
  word.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`).replace(/\./g, "\\.")
).join("|")
/** A title's, a Latin abbreviation's, or an initial's full stop that the guards step over, as above. */
const ABBREVIATION_STOP = String.raw`(?:^|[^\p{L}\p{N}\p{Cs}_)*~${"`"}\[])[*~${"`"}\[]{0,4}(?:${ANY_CASE_ABBREVIATIONS}|\p{Lu})\.`
/** Not a sentence's end: a mark from `.!?…` (but an abbreviation's stop), closing quotes, brackets, or `marks`, a space. */
const noEnd = (marks: string) =>
  String.raw`(?![!?…]["'”’)\]}${marks}]*\s|\.(?:(?<!${ABBREVIATION_STOP})["'”’)\]}${marks}]*|[${marks}]*["'”’)\]}]["'”’)\]}${marks}]*)\s)`
/** Not closing quotes, brackets, or `marks` and then a space: what inline Markdown's marks enclose doesn't start so. */
const noSpace = (marks: string) => String.raw`(?!["'”’)\]}${marks}]*\s)`
const INLINE_MARKS = "*_~`"

const RE_CODE_FENCE = /```[\s\S]*?(```|$)/g
const RE_TABLE_LINE = /^\s*\|.*\|\s*$/gm
const RE_IMAGE = new RegExp(String.raw`!\[(?:${noEnd(INLINE_MARKS)}[^\]\n<>])*\]\((?:${noEnd(INLINE_MARKS)}[^)\n<>])*\)`, "gu")
const RE_LINK = new RegExp(
  String.raw`\[${noSpace(INLINE_MARKS)}((?:${noEnd(INLINE_MARKS)}[^\]\n<>])+)\]\((?:${noEnd(INLINE_MARKS)}[^)\n<>])*\)`,
  "gu"
)
/** An HTML tag starts with a letter (`<b>`, `</p>`, `<Card …/>`), so "a < b … c > d" isn't one. */
const RE_HTML_TAG = new RegExp(String.raw`<\/?[A-Za-z](?:${noEnd(INLINE_MARKS)}[^<>\n])*>`, "gu")
const RE_INLINE_CODE = new RegExp("`" + noSpace("*_~") + "((?:" + noEnd("*_~") + "[^`\\n])*)`", "gu")
const RE_HEADING = /^[ \t]{0,3}#{1,6}[ \t]+(.*)$/gm
const RE_LIST_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(.*)$/gm
const RE_BLOCKQUOTE = /^\s*>\s?/gm
/** `*a*`, `**a**`, `~~a~~` anywhere; `_a_` and `__a__` only around words, so snake_case and `get_user` keep theirs. */
const RE_EMPHASIS = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(__|_)${noSpace("`")}((?:${noEnd("`")}[^*_~\n])+?)\1(?![\p{L}\p{N}_])` +
    String.raw`|(\*\*|\*|~~)${noSpace("`")}((?:${noEnd("`")}[^*_~\n])+?)\3`,
  "gu"
)
const RE_URL = /https?:\/\/\S+/g
const RE_HSPACE = /[ \t]+/g
const RE_BLANK_LINES = /\n{2,}/g
/**
 * Where one sentence ends and the next begins: after `.!?…` and a closing quote or bracket, before a capital or a
 * digit in any script, after any opening quotes, brackets, `¿` `¡`, or inline marks that may yet go ("Hi. **Bold**").
 */
const RE_SENTENCE_SPLIT = /(?<=[.!?…]["'”’)\]}]?)\s+(?=[*_~`"'“‘(\[¿¡]*[\p{Lu}\p{N}])/u
const RE_HAS_WORD = /[\p{L}\p{N}]/u
const RE_LIST_TRIGGER = /(?:^|\n)[ \t]*(?:[-*+]|\d+[.)])[ \t]/
const RE_LOWER_ONLY = /^[a-z ,;:']+$/

/**
 * Sentences, without breaking after titles, initials, or inside numbers. A sentence starts with a capital letter or
 * a digit in any script ("Élise", "¿Qué"), and "No." ends one unless a number follows.
 */
export function sentences(text: string): string[] {
  const parts: string[] = []
  const pieces = text.replace(/\s+/g, " ").trim().split(RE_SENTENCE_SPLIT)
  let current = ""
  pieces.forEach((piece, index) => {
    current = current ? `${current} ${piece}` : piece
    if (!abbreviated(current, pieces[index + 1] ?? "")) {
      parts.push(current)
      current = ""
    }
  })
  if (current) parts.push(current)
  return parts.filter((part) => RE_HAS_WORD.test(part))
}

/**
 * The text with a full stop when it ends without a mark: before one the voice lets the last syllable fall, without
 * one the audio breaks off. A face or sign after the last word ("see you :)") is no mark; a comma or colon is.
 */
export function finished(text: string): string {
  const body = text.replace(/\s+$/, "")
  if (!body) return text
  const last = body.split(/\s+/).pop()!
  const marked = RE_HAS_WORD.test(last) ? /[.!?…,;:]["'”’)\]»*_~`]*$/.test(last) : /[.!?…]/.test(last) || /^[,;:]$/.test(last)
  return marked ? text : `${body}.`
}

/**
 * What of a reply's Markdown can be read aloud: code, tables, images, and UI cards are left out, links read as their
 * text, and the marks around words go. As in Markdown, a line's own marks (a heading's, a list item's, a quote's) are
 * read from the line as written, before what's inside it, so taking away an image or tag can't make one.
 */
export function speakable(markdown: string): string {
  let s = markdown
  if (s.includes("```")) s = s.replace(RE_CODE_FENCE, " ")
  if (s.includes("|")) s = s.replace(RE_TABLE_LINE, " ")
  if (s.includes("#")) s = s.replace(RE_HEADING, "$1.")
  if (RE_LIST_TRIGGER.test(s)) s = s.replace(RE_LIST_ITEM, (_, item: string) => finished(item))
  if (s.includes(">")) s = s.replace(RE_BLOCKQUOTE, "")
  if (s.includes("![")) s = s.replace(RE_IMAGE, " ")
  if (s.includes("](")) s = s.replace(RE_LINK, "$1")
  if (s.includes("<")) s = s.replace(RE_HTML_TAG, " ")
  if (s.includes("`")) s = s.replace(RE_INLINE_CODE, "$1")
  if (s.includes("*") || s.includes("_") || s.includes("~")) {
    s = s.replace(RE_EMPHASIS, (_, _under: string, underlined?: string, _mark?: string, marked?: string) => underlined ?? marked ?? "")
  }
  if (s.includes("http")) s = s.replace(RE_URL, "a link")
  return s.replace(RE_HSPACE, " ").replace(RE_BLANK_LINES, "\n").trim()
}

/** Stands for where a reply so far ends, so what `speakable` adds at a line's end (a heading's or item's stop) is left off. */
const END_OF_SO_FAR = "\uE000"
/** A line that may yet be a table row, which isn't read. */
const RE_TABLE_START = /^\s*\|/
/**
 * A line so far that may yet be the mark of a list item or heading ("1.", "-", "##"), which isn't read, also as the
 * start of a heading's text ("# 1."): `speakable` takes a list item's mark from it too.
 */
const RE_LINE_MARK_START = /^[ \t]*(?:#{1,6}[ \t]+)?(?:[-*+]|\d+[.)]?|#{1,6})$/

/**
 * A reply so far without a code fence that's still open (`speakable` leaves it out anyway, but it would take the end
 * mark with it), a table row still coming in, or a line that may yet start with a list item's or heading's mark.
 */
function settledPart(markdown: string): string {
  // Fences pair up as RE_CODE_FENCE takes them; a line break inside one doesn't end the line it's in.
  let open = -1
  let lineStart = 0
  for (let at = 0; at < markdown.length; at++) {
    if (markdown.startsWith("```", at)) {
      open = open < 0 ? at : -1
      at += 2
    } else if (open < 0 && markdown[at] === "\n") {
      lineStart = at + 1
    }
  }
  const text = open < 0 ? markdown : markdown.slice(0, open)
  const lastLine = text.slice(lineStart)
  return RE_TABLE_START.test(lastLine) || RE_LINE_MARK_START.test(lastLine) ? text.slice(0, lineStart) : text
}

/**
 * What can be read aloud of a reply that is still streaming in. Up to its last sentence end or line break it is the
 * start of `speakable` of the whole reply, however the reply goes on (inline Markdown never spans one); after that,
 * the words may still change. A table row still coming in isn't in it, nor the stop `speakable` gives a heading or
 * list item when its line is over.
 */
function speakableSettled(settled: string): string {
  const clean = speakable(settled + END_OF_SO_FAR)
  const end = clean.lastIndexOf(END_OF_SO_FAR)
  // An address takes the mark (and a line's stop) with it; it reads "a link" however it goes on.
  return (end < 0 ? clean : clean.slice(0, end)).trim()
}

export function speakableSoFar(markdown: string): string {
  return speakableSettled(settledPart(markdown))
}

/**
 * The start of the last paragraph of `tail` outside a code fence (-1 if none). Inline Markdown never spans a line
 * and line rules start at one, so Markdown before and after it cleans the same as the whole.
 */
function lastParagraphStart(tail: string): number {
  let inFence = false
  let best = -1
  for (let i = 0, n = tail.length; i < n; i++) {
    if (tail.startsWith("```", i)) {
      inFence = !inFence
      i += 2
    } else if (!inFence && tail[i] === "\n" && tail[i + 1] === "\n") {
      let j = i + 2
      while (j < n && tail[j] === "\n") j++
      if (j < n) best = j
      i = j - 1
    }
  }
  return best
}

/**
 * Cuts a reply into sentences while it streams: `take` returns the sentences complete so far that haven't been
 * taken (a sentence is complete once text follows it), `rest` what's left once the reply has ended. Together they
 * are `sentences(speakable(reply))`, each once. Advances a raw-text commit cursor at paragraph starts so streaming
 * stays O(L) instead of O(L²).
 */
export function sentenceStream() {
  let last = "", rawOffset = 0, headAnchor = "", cutAnchor = "", lastTail = "", tailSaid = ""
  let tailSaidList: string[] = []
  const committed: string[] = []

  const diff = (list: string[], prior: string[], priorJoined: string) => {
    if (list.length === 0) return { next: [] as string[], list: prior, joined: priorJoined }
    if (prior.length > 0 && list.length >= prior.length && prior.every((s, i) => list[i] === s)) {
      return list.length === prior.length ? { next: [], list: prior, joined: priorJoined } : { next: list.slice(prior.length), list, joined: list.join(" ") }
    }
    const joined = list.join(" ")
    if (joined.length <= priorJoined.length) return { next: [], list: prior, joined: priorJoined }
    let start = 0
    const next = joined.startsWith(priorJoined)
      ? sentences(joined.slice(priorJoined.length))
      : list.filter((s) => (start += s.length + 1) - s.length - 1 >= priorJoined.length)
    return { next, list, joined }
  }

  const run = (text: string, isFinal: boolean): string[] => {
    const appended = text === last || (text.length >= last.length && (rawOffset === 0
      ? text.startsWith(last)
      : text.startsWith(headAnchor) && text.startsWith(cutAnchor, rawOffset - cutAnchor.length) && text.startsWith(lastTail, rawOffset)))
    const prevLen = last.length
    last = text
    // Until the reply is over, only what can't change: the last sentence may still be growing.
    const split = (markdown: string) => (isFinal ? sentences(speakable(markdown)) : sentences(speakableSoFar(markdown)).slice(0, -1))
    if (!appended) {
      rawOffset = 0; headAnchor = ""; cutAnchor = ""; lastTail = text
      const allPrior = [...committed, ...tailSaidList]
      const res = diff(split(text), allPrior, allPrior.join(" "))
      committed.length = 0; tailSaidList = res.list; tailSaid = res.joined
      return res.next
    }
    const tail = rawOffset > 0 ? text.slice(rawOffset) : text
    lastTail = tail
    if (!isFinal && prevLen > 0 && RE_LOWER_ONLY.test(text.slice(prevLen))) return []
    const res = diff(split(tail), tailSaidList, tailSaid)
    tailSaidList = res.list
    tailSaid = res.joined
    if (res.next.length > 0 && !isFinal && tail.length > 160) {
      const cut = lastParagraphStart(tail)
      if (cut > 0) {
        const pre = sentences(speakable(tail.slice(0, cut)))
        if (pre.length > 0 && pre.length <= tailSaidList.length && pre.every((s, i) => tailSaidList[i] === s)) {
          committed.push(...pre)
          if (rawOffset === 0) headAnchor = last.slice(0, Math.min(32, cut))
          rawOffset += cut
          cutAnchor = tail.slice(Math.max(0, cut - 32), cut)
          lastTail = tail.slice(cut)
          tailSaidList = tailSaidList.slice(pre.length)
          tailSaid = tailSaidList.join(" ")
        }
      }
    }
    return res.next
  }

  return {
    take: (text: string): string[] => (text === last ? [] : run(text, false)),
    rest: (text = last): string[] => run(text, true)
  }
}

const RE_WORD_COUNT = /[\p{L}\p{N}']+/gu
const RE_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u
/** A list item's number ("1."), held for the item it numbers. */
const RE_ITEM_NUMBER = /^\d+\.$/
/** Marks of inline Markdown, which more of a reply may still pair up differently. */
const RE_OPEN_MARK = /[*_~`<[]/
const RE_CLAUSE_CHARS = /^[,;:—–]$/
/** Closing quotes and brackets: a stop before one ends a sentence, after an abbreviation too. */
const SENTENCE_CLOSERS = `"'”’)]}`
/** What may stand between a sentence's last mark and the space after it: closing quotes and brackets, inline marks. */
const AFTER_SENTENCE_MARK = `${SENTENCE_CLOSERS}*_~\``

/**
 * Whether the full stop at `stop` of a reply's Markdown may be one that inline Markdown's guards step over: after a
 * title, a Latin abbreviation, or an initial, as written or once a code span or link that ends at it goes ("`Dr`.",
 * "[Dr](u)."). What comes before the word may change too, so this doesn't ask that it can't join the word before.
 */
function mayBeAbbreviationStop(markdown: string, stop: number): boolean {
  // Enough for the longest ("prof.") and what's before it.
  const before = markdown.slice(Math.max(0, stop - 5), stop + 1)
  return endsInAbbreviation(before) || /[`)]\.$/.test(before)
}

/**
 * Whether the last sentence of a reply so far (after its last sentence end or line break) has inline Markdown in it.
 * More of the reply may still pair its marks up differently (a `*` an image takes, a backtick that opens a fence), and
 * change the words before a clause pause in it; a sentence end or a line break bounds them. An abbreviation's stop
 * doesn't ("**See Dr. Smith, who …").
 */
function lastSentenceHasMarks(markdown: string): boolean {
  for (let at = markdown.length - 1; at >= 0; at--) {
    const ch = markdown[at]!
    if (ch === "\n") return false
    if (/\s/.test(ch)) {
      let before = at - 1
      let closed = false
      for (; before >= 0 && AFTER_SENTENCE_MARK.includes(markdown[before]!); before--) {
        closed ||= SENTENCE_CLOSERS.includes(markdown[before]!)
      }
      const stop = markdown[before]
      if (stop !== undefined && ".!?…".includes(stop) && (stop !== "." || closed || !mayBeAbbreviationStop(markdown, before))) {
        return false
      }
    } else if (RE_OPEN_MARK.test(ch)) {
      return true
    }
  }
  return false
}

/**
 * A run-on sentence is split at a clause pause (`,` `;` `:` `—` `–`) once the part before it is at least this long
 * (characters and words), so a long first sentence doesn't hold back the voice; anything shorter is read whole.
 * Reverb-TTS reads each piece on its own, so a sentence cut into fragments loses its intonation and sounds rushed.
 */
export const FIRST_CLAUSE_MIN_CHARS = 80
export const FIRST_CLAUSE_MIN_WORDS = 12
export const CLAUSE_MIN_CHARS = 120
export const CLAUSE_MIN_WORDS = 18

/**
 * Streaming phrase splitter for live voice calls:
 * - Emits a completed sentence as soon as whitespace follows `.`, `!`, `?`, or `…` (no waiting for sentence 2).
 * - Reads sentences whole. Only a long run-on sentence is split, at a clause pause, once the part before it has
 *   reached FIRST_CLAUSE_MIN_* (the first phrase of a reply) or CLAUSE_MIN_* (later ones), and while the reply streams
 *   in, only when its last sentence has no inline Markdown that may still change.
 * - Reads only what more of the reply can't change (`speakableSoFar`), so together the phrases are
 *   `speakable(reply)`, each word once, however the reply arrives.
 */
export function phraseStream() {
  let lastRaw = ""
  /** Paragraph-level commit cursor so long streaming replies stay O(L) instead of re-regexing from index 0 per token. */
  let rawOffset = 0
  let headAnchor = ""
  let cutAnchor = ""
  let lastTail = ""
  /** The cleaned text read so far in the current uncommitted tail, without the space after it. */
  let readText = ""
  /** Clean text already committed before `rawOffset` (used if a rewrite forces falling back to index 0). */
  let committedCleanLen = 0
  let emittedCount = 0

  const countWords = (s: string) => (s.match(RE_WORD_COUNT) ?? []).length

  const findNextFlush = (remaining: string, isFirst: boolean, hasTrailingBreak: boolean, clausesSettled: boolean): number => {
    const minClauseWords = isFirst ? FIRST_CLAUSE_MIN_WORDS : CLAUSE_MIN_WORDS
    const minClauseChars = isFirst ? FIRST_CLAUSE_MIN_CHARS : CLAUSE_MIN_CHARS
    for (let i = 0; i < remaining.length; i++) {
      const ch = remaining[i]!
      // Paragraph break with content before and after
      if (ch === "\n") {
        const prefix = remaining.slice(0, i).trim()
        if (prefix.length > 0 && remaining.slice(i + 1).trim().length > 0) return i + 1
        continue
      }
      // Sentence ending punctuation followed by optional closers and whitespace (or trailing break in raw stream)
      if (ch === "." || ch === "!" || ch === "?" || ch === "…") {
        let end = i + 1
        while (end < remaining.length && `"'”’)]}`.includes(remaining[end]!)) end++
        const followedBySpace = (end < remaining.length && /\s/.test(remaining[end]!)) || (end === remaining.length && hasTrailingBreak)
        if (followedBySpace) {
          const candidate = remaining.slice(0, end).trim()
          let next = end
          while (next < remaining.length && /\s/.test(remaining[next]!)) next++
          if (ch === "." && (abbreviated(candidate, remaining.slice(next)) || RE_ITEM_NUMBER.test(candidate))) {
            continue
          }
          if (RE_LETTER_OR_DIGIT.test(candidate)) return next
        }
        continue
      }
      // Natural clause pause followed by whitespace and more text
      if (RE_CLAUSE_CHARS.test(ch)) {
        const end = i + 1
        if (end < remaining.length && /\s/.test(remaining[end]!)) {
          let next = end
          while (next < remaining.length && /\s/.test(remaining[next]!)) next++
          if (next < remaining.length) {
            const candidate = remaining.slice(0, end).trim()
            if (clausesSettled && candidate.length >= minClauseChars && countWords(candidate) >= minClauseWords) {
              return next
            }
          }
        }
      }
    }
    return -1
  }

  const run = (raw: string, isFinal: boolean): string[] => {
    if (!isFinal && raw === lastRaw) return []
    const appended =
      raw === lastRaw ||
      (raw.length >= lastRaw.length &&
        (rawOffset === 0
          ? raw.startsWith(lastRaw)
          : raw.startsWith(headAnchor) &&
            raw.startsWith(cutAnchor, rawOffset - cutAnchor.length) &&
            raw.startsWith(lastTail, rawOffset)))
    lastRaw = raw
    if (!appended && rawOffset > 0) {
      // Reply was rewritten before the committed boundary: reset to index 0 using total previously-read length.
      rawOffset = 0
      headAnchor = ""
      cutAnchor = ""
      lastTail = raw
      const totalRead = committedCleanLen + readText.length
      committedCleanLen = 0
      readText = " ".repeat(totalRead)
    }
    const tail = rawOffset > 0 ? raw.slice(rawOffset) : raw
    lastTail = tail
    const settled = isFinal ? tail : settledPart(tail)
    // What's left off for now (an open code fence, a line that may yet be a table row or a list item) comes after a break.
    const hasTrailingBreak = settled !== tail || /\s$/.test(tail)
    const clausesSettled = isFinal || !lastSentenceHasMarks(settled)
    // Skip duplicate settledPart(settled) call by cleaning `settled` directly.
    const clean = isFinal ? speakable(tail) : speakableSettled(settled)
    if (!clean) return []
    // What was read stays the start of the text as more streams in, so reading goes on where it stopped. A reply that
    // was rewritten rather than continued isn't read again from where they differ.
    if (!clean.startsWith(readText)) readText = clean.slice(0, readText.length)
    let remaining = clean.slice(readText.length)
    const out: string[] = []
    while (remaining.length > 0) {
      const cut = findNextFlush(remaining, emittedCount === 0, hasTrailingBreak, clausesSettled)
      if (cut <= 0) break
      const piece = remaining.slice(0, cut).trim()
      readText += remaining.slice(0, cut)
      remaining = remaining.slice(cut)
      if (piece && RE_LETTER_OR_DIGIT.test(piece)) {
        out.push(piece)
        emittedCount++
      }
    }
    readText = readText.trimEnd()
    if (isFinal) {
      const tailPiece = remaining.trim()
      readText = clean
      if (tailPiece && RE_LETTER_OR_DIGIT.test(tailPiece)) {
        out.push(tailPiece)
        emittedCount++
      }
    } else if (out.length > 0 && tail.length > 160) {
      // Advance paragraph commit cursor once everything before the last blank-line boundary has been read.
      const cut = lastParagraphStart(tail)
      if (cut > 0) {
        const preClean = speakable(tail.slice(0, cut)).trimEnd()
        if (
          preClean.length > 0 &&
          readText.startsWith(preClean) &&
          (readText.length === preClean.length || /\s/.test(readText[preClean.length]!))
        ) {
          if (rawOffset === 0) headAnchor = raw.slice(0, Math.min(32, cut))
          rawOffset += cut
          cutAnchor = tail.slice(Math.max(0, cut - 32), cut)
          lastTail = tail.slice(cut)
          committedCleanLen += preClean.length + 1
          readText = readText.slice(preClean.length).trimStart()
        }
      }
    }
    return out
  }

  return {
    take: (text: string): string[] => run(text, false),
    rest: (text = lastRaw): string[] => run(text, true)
  }
}

/**
 * A spoken phrase this short (in words) is held for a moment so it's read together with the sentence after it:
 * Reverb-TTS reads "Got it." alone slowly and oddly, and "Got it. Here's what I found." naturally.
 */
export const SHORT_PHRASE_WORDS = 4
/** How long a short phrase waits for the next one before it's read on its own. */
export const SHORT_PHRASE_HOLD_MS = 600

export const isShortPhrase = (text: string) => (text.match(RE_WORD_COUNT) ?? []).length < SHORT_PHRASE_WORDS

/**
 * The pause, in seconds, after a spoken piece that ends with `text`'s last mark, before the next one (Reverb-TTS's
 * `pause_after`, which its long-text reader puts between chunks): a beat after a sentence, a breath after a comma.
 */
export function pauseAfter(text: string): number {
  const end = text.replace(/[\s"'”’»)\]}]+$/, "")
  if (end.endsWith("...") || end.endsWith("…")) return 1
  switch (end[end.length - 1]) {
    case ".":
      return 0.375
    case "?":
      return 0.5
    case "!":
      return 0.25
    case ";":
      return 0.4
    case ",":
      return 0.13
    case ":":
      return 0.25
    case "-":
    case "—":
    case "–":
      return 0.2
    default:
      return 0
  }
}

/**
 * Whether a spoken chunk ends a sentence (`.` `!` `?` `…`, before any closing quotes or brackets). Only then does
 * Reverb's audio end in silence that its 0.2 s end cut can take; a chunk ending mid-sentence is still speaking there.
 */
export const endsSentence = (text: string) => /[.!?…]$/.test(text.replace(/[\s"'”’»)\]}]+$/, ""))

/** How long after your last new words a pause counts as the end of what you're saying. */
export const END_OF_TURN_MS = 1_200
/** The same, when your words so far trail off mid-thought ("and", "the", "um", a comma): you're probably going on. */
export const TRAILING_END_OF_TURN_MS = 2_200

/** Words a thought rarely ends on: after one of these, a pause is a breath or a search for the next word. */
const TRAILING_WORDS = new Set([
  "a", "an", "the",
  "and", "but", "or", "nor", "so", "because", "cause", "cuz", "if", "although", "though", "unless", "whether", "while",
  "whereas", "than", "plus", "also", "as",
  "of", "to", "for", "with", "into", "onto", "from", "in", "at", "about",
  "my", "your", "our", "their", "i",
  "um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "hmm", "like", "just",
  "gonna", "wanna", "gotta"
])

/** Whether what you've said so far stops mid-thought: on a comma or dash, an ellipsis, or a word like "and" or "the". */
export function trailsOff(text: string): boolean {
  const body = text.replace(/[\s"'”’»)\]}]+$/, "")
  if (!body) return false
  if (body.endsWith("...") || body.endsWith("…")) return true
  if (/[,;:—–-]$/.test(body)) return true
  if (/[.!?]$/.test(body)) return false
  const words = body.toLowerCase().match(RE_WORD_COUNT)
  return words ? TRAILING_WORDS.has(words[words.length - 1]!) : false
}

/** How long a pause after `text` (what you've said so far) has to be before it's sent. */
export const endOfTurnDelay = (text: string) => (trailsOff(text) ? TRAILING_END_OF_TURN_MS : END_OF_TURN_MS)

/**
 * Splits a spoken phrase into chunks Reverb-TTS reads in one pass each, preferring sentence boundaries, then clause
 * pauses, then words. Phrases are sentence-sized already, so this only cuts very long ones: fewer, longer chunks keep
 * the voice's intonation whole.
 */
export function splitVoiceChunks(text: string, firstMaxChars = 240, nextMaxChars = 240): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim()
  if (!cleaned) return []
  if (cleaned.length <= firstMaxChars) return [cleaned]
  const out: string[] = []
  let rest = cleaned
  while (rest.length > 0) {
    const limit = out.length === 0 ? firstMaxChars : nextMaxChars
    if (rest.length <= limit) {
      out.push(rest)
      break
    }
    const window = rest.slice(0, limit + 1)
    let cut = -1
    // Prefer sentence ending inside the window (past the first ~30% so chunks aren't tiny)
    const minCut = Math.floor(limit * 0.35)
    for (let i = window.length - 1; i >= minCut; i--) {
      if (/[.!?…]/.test(window[i - 1]!) && /\s/.test(window[i]!)) {
        const head = window.slice(0, i).trim()
        if (!abbreviated(head, rest.slice(i).trimStart())) {
          cut = i
          break
        }
      }
    }
    // Fall back to clause punctuation
    if (cut < 0) {
      for (let i = window.length - 1; i >= minCut; i--) {
        if (/[,;:—–]/.test(window[i - 1]!) && /\s/.test(window[i]!)) {
          cut = i
          break
        }
      }
    }
    // Fall back to nearest word boundary
    if (cut < 0) {
      cut = window.lastIndexOf(" ")
      if (cut < minCut) cut = rest.indexOf(" ", limit)
    }
    if (cut <= 0) {
      out.push(rest)
      break
    }
    const piece = rest.slice(0, cut).trim()
    if (piece) out.push(piece)
    rest = rest.slice(cut).trim()
  }
  return out
}
