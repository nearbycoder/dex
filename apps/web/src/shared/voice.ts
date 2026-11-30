/**
 * Voice calls with sidekicks. Each app speaks with tiny-voca (https://huggingface.co/n4ze3m/tiny-voca), a 4.5M-parameter
 * English text-to-speech model, run on the device: Dex serves its files (/api/voice/model/<file>) and turns text
 * into the phoneme ids it reads (/api/voice/phonemes, with dizione ported in src/server/voice). Listening is the
 * device's own speech recognition. What you say goes into the sidekick's conversation like a typed message, marked
 * as spoken, and the reply is read aloud a sentence at a time as it streams in.
 */

/** tiny-voca's two voices: its `voice` input is the index. */
export const VOICES = ["F2", "M2"] as const
export type Voice = (typeof VOICES)[number]

export const VOICE_LABELS: Record<Voice, string> = { F2: "Bright (female)", M2: "Warm (male)" }

/** A sidekick without a voice of their own gets one from their name, so it stays the same from call to call. */
export const voiceOf = (character: { readonly id: string; readonly voice?: Voice | null }): Voice => {
  if (character.voice && VOICES.includes(character.voice)) return character.voice
  let hash = 0
  for (const char of character.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return VOICES[hash % VOICES.length]!
}

/**
 * The Hugging Face revision of tiny-voca Dex uses: the model and its phonemizer data must stay a matched pair. Apps
 * put it in the model's address, so a new revision is a new file to their caches.
 */
export const TINY_VOCA_REVISION = "e5f9b11651a4db525fb207a56a91e4df2d1dd387"

/** Where an app downloads one of tiny-voca's files (signed in). */
export const modelUrl = (file: "model.onnx" | "config.json") => `/api/voice/model/${file}?v=${TINY_VOCA_REVISION.slice(0, 12)}`

/** The model's sample rate (config.json `sample_rate`). */
export const VOICE_SAMPLE_RATE = 24_000

/** The longest text one phonemes request takes. */
export const MAX_SPOKEN_CHARS = 4_000

/** One piece the model reads in a call: up to 512 phonemes (config.json `max_tokens`) with their stress. */
export interface Utterance {
  readonly ids: number[]
  readonly stress: number[]
  /** The phonemes as text, for debugging. */
  readonly phonemes: string
}

/** /api/voice/phonemes: `{ text }` in, each sentence's utterances out (none for a sentence with nothing to say). */
export interface PhonemesResponse {
  readonly sentences: ReadonlyArray<{ readonly text: string; readonly utterances: ReadonlyArray<Utterance> }>
}

const ABBREVIATIONS = /(?:\b(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|no|inc|ltd|co|e\.g|i\.e|a\.m|p\.m)|\b[A-Z])\.$/i

const RE_CODE_FENCE = /```[\s\S]*?(```|$)/g
const RE_TABLE_LINE = /^\s*\|.*\|\s*$/gm
const RE_IMAGE = /!\[[^\]]*\]\([^)]*\)/g
const RE_LINK = /\[([^\]]+)\]\([^)]*\)/g
const RE_HTML_TAG = /<[^>\n]+>/g
const RE_INLINE_CODE = /`([^`]*)`/g
const RE_HEADING = /^\s{0,3}#{1,6}\s+(.*)$/gm
const RE_LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/gm
const RE_BLOCKQUOTE = /^\s*>\s?/gm
const RE_EMPHASIS = /(\*\*|__|\*|_|~~)(?=\S)([^*_~\n]+?)\1/g
const RE_URL = /https?:\/\/\S+/g
const RE_HSPACE = /[ \t]+/g
const RE_BLANK_LINES = /\n{2,}/g
const RE_SENTENCE_SPLIT = /(?<=[.!?…]["')\]]?)\s+(?=["'([]?[A-Z0-9])/
const RE_HAS_WORD = /[\p{L}\p{N}]/u
const RE_LIST_TRIGGER = /(?:^|\n)[ \t]*(?:[-*+]|\d+[.)])[ \t]/
const RE_LOWER_ONLY = /^[a-z ,;:']+$/

/**
 * Sentences, without breaking after titles, initials, or inside numbers. The same rule as tiny-voca's own
 * (`tiny_voca.infer.sentences`, and its web demo's worker.js).
 */
export function sentences(text: string): string[] {
  const parts: string[] = []
  let current = ""
  for (const piece of text.replace(/\s+/g, " ").trim().split(RE_SENTENCE_SPLIT)) {
    current = current ? `${current} ${piece}` : piece
    if (!ABBREVIATIONS.test(current)) {
      parts.push(current)
      current = ""
    }
  }
  if (current) parts.push(current)
  return parts.filter((part) => RE_HAS_WORD.test(part))
}

/**
 * The text with a full stop when it ends without a mark: before one the voice lets the last syllable fall, without
 * one the audio breaks off. A face or sign after the last word ("see you :)") is no mark; a comma or colon is.
 * The same rule as `tiny_voca.infer.finished`.
 */
export function finished(text: string): string {
  const body = text.replace(/\s+$/, "")
  if (!body) return text
  const last = body.split(/\s+/).pop()!
  const marked = RE_HAS_WORD.test(last) ? /[.!?…,;:]["'”’)\]»]*$/.test(last) : /[.!?…]/.test(last) || /^[,;:]$/.test(last)
  return marked ? text : `${body}.`
}

/**
 * What of a reply's Markdown can be read aloud: code, tables, images, and UI cards are left out, links read as their
 * text, and the marks around words go.
 */
export function speakable(markdown: string): string {
  let s = markdown
  if (s.includes("```")) s = s.replace(RE_CODE_FENCE, " ")
  if (s.includes("|")) s = s.replace(RE_TABLE_LINE, " ")
  if (s.includes("![")) s = s.replace(RE_IMAGE, " ")
  if (s.includes("](")) s = s.replace(RE_LINK, "$1")
  if (s.includes("<")) s = s.replace(RE_HTML_TAG, " ")
  if (s.includes("`")) s = s.replace(RE_INLINE_CODE, "$1")
  if (s.includes("#")) s = s.replace(RE_HEADING, "$1.")
  if (RE_LIST_TRIGGER.test(s)) s = s.replace(RE_LIST_ITEM, (_, item: string) => finished(item))
  if (s.includes(">")) s = s.replace(RE_BLOCKQUOTE, "")
  if (s.includes("*") || s.includes("_") || s.includes("~")) s = s.replace(RE_EMPHASIS, "$2")
  if (s.includes("http")) s = s.replace(RE_URL, "a link")
  return s.replace(RE_HSPACE, " ").replace(RE_BLANK_LINES, "\n").trim()
}

/** Finds the rightmost safe raw-Markdown sentence/paragraph cut in `tail` outside fences, code, links, tags, and emphasis. */
function findSafeRawCut(tail: string): number {
  let inFence = false, inCode = false, inTag = false, star = false, under = false, tilde = false, pipe = false, depth = 0
  let best = -1
  for (let i = 0, n = tail.length; i < n; i++) {
    const ch = tail[i]!
    if (ch === "\n") {
      inTag = star = under = tilde = pipe = false
      if (!inFence && !inCode && depth === 0 && tail[i + 1] === "\n") {
        let j = i + 2
        while (j < n && tail[j] === "\n") j++
        if (j < n) best = j
      }
      continue
    }
    if (!inCode && ch === "`" && tail[i + 1] === "`" && tail[i + 2] === "`") { inFence = !inFence; i += 2; continue }
    if (inFence) continue
    if (ch === "`") { inCode = !inCode; continue }
    if (inCode) continue
    if (ch === "<") { inTag = true; continue }
    if (ch === ">") { inTag = false; continue }
    if (inTag) continue
    if (ch === "[" || (ch === "(" && tail[i - 1] === "]")) { depth++; continue }
    if ((ch === "]" || ch === ")") && depth > 0) { depth--; continue }
    if (ch === "|") { pipe = true; continue }
    if (ch === "*") { if (tail[i + 1] === "*") i++; star = !star; continue }
    if (ch === "_") { if (tail[i + 1] === "_") i++; under = !under; continue }
    if (ch === "~" && tail[i + 1] === "~") { tilde = !tilde; i++; continue }
    if ((ch === " " || ch === "\t") && depth === 0 && !star && !under && !tilde && !pipe && i > 0) {
      let endIdx = i - 1
      let prev = tail[endIdx]!
      if (prev === '"' || prev === "'" || prev === ")" || prev === "]") prev = endIdx > 0 ? tail[--endIdx]! : ""
      if (prev === "." || prev === "!" || prev === "?" || prev === "…") {
        let j = i + 1
        while (j < n && (tail[j] === " " || tail[j] === "\t")) j++
        if (j < n) {
          let nextCh = tail[j]!
          if (nextCh === '"' || nextCh === "'" || nextCh === "(" || nextCh === "[") nextCh = j + 1 < n ? tail[j + 1]! : ""
          const code = nextCh.charCodeAt(0)
          if (((code >= 65 && code <= 90) || (code >= 48 && code <= 57)) && !ABBREVIATIONS.test(tail.slice(Math.max(0, i - 16), i))) {
            best = j
          }
        }
      }
    }
  }
  return best
}

/**
 * Cuts a reply into sentences while it streams: `take` returns the sentences complete so far that haven't been
 * taken (a sentence is complete once text follows it), `rest` what's left once the reply has ended. Advances a safe
 * raw-text commit cursor so streaming stays O(L) instead of O(L²).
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
    if (!appended) {
      rawOffset = 0; headAnchor = ""; cutAnchor = ""; lastTail = text
      const allPrior = [...committed, ...tailSaidList]
      const list = sentences(speakable(text))
      const res = diff(isFinal ? list : list.slice(0, -1), allPrior, allPrior.join(" "))
      committed.length = 0; tailSaidList = res.list; tailSaid = res.joined
      return res.next
    }
    const tail = rawOffset > 0 ? text.slice(rawOffset) : text
    lastTail = tail
    if (!isFinal && prevLen > 0 && RE_LOWER_ONLY.test(text.slice(prevLen))) return []
    const list = sentences(speakable(tail))
    const res = diff(isFinal ? list : list.slice(0, -1), tailSaidList, tailSaid)
    tailSaidList = res.list
    tailSaid = res.joined
    if (res.next.length > 0 && !isFinal && tail.length > 160) {
      const cut = findSafeRawCut(tail)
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
