// The phonemizer: text -> spoken words of phones, clause by clause (dizione's engine.py). For one word: a
// pronunciation written inline, the built-in exceptions (and names of several words), function words and phrases,
// the dictionary, regular endings and compounds of dictionary words, "-leigh" and "-virus" words, then the model.

import { Aligner } from "./align.ts"
import { convert, fromLexiconText, fromText, settleStress } from "./convert.ts"
import { TABLES } from "./data.ts"
import { Model } from "./g2p.ts"
import { Homographs } from "./homographs.ts"
import { compound, derive, plural } from "./morphology.ts"
import { Normalizer, type Token, type Word } from "./normalize.ts"
import { end, re } from "./py.ts"
import { groups, joinClause, promote, stressClause, type Unit, unit } from "./sentence.ts"
import type { Phones, Piece } from "./symbols.ts"
import { type Entry, entryPhones, functionWords, mapping, names, phrases, pronunciations } from "./tables.ts"



const LEIGH = re(`(?<=[a-z]{2})leigh(?=s?${end})`)
const VIRUS = ["viruses", "virus"]
const ORDINARY_ENDINGS = ["s", "es", "ed", "ing"] as const
// Bound the per-word cache so a long-lived Worker isolate cannot grow without limit.
const WORD_CACHE_HALF = 5_000
const UTF8 = new TextDecoder()

interface LexiconLookup {
  get(word: string): string | undefined
  has(word: string): boolean
}

/** Zero-parse binary search over a strictly sorted UTF-8 `word\tphones\n` TSV buffer (0 ms startup, ~0 B heap). */
class BinaryLexicon implements LexiconLookup {
  private readonly bytes: Uint8Array
  constructor(bytes: Uint8Array) {
    this.bytes = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes
  }
  private findTab(word: string): number {
    const n = word.length, bytes = this.bytes
    if (n === 0) return -1
    for (let i = 0; i < n; i++) if (word.charCodeAt(i) >= 128) return -1
    let lo = 0, hi = bytes.length
    while (lo < hi) {
      let lineStart = (lo + hi) >>> 1
      while (lineStart > lo && bytes[lineStart - 1] !== 10) lineStart--
      let p = lineStart, i = 0, cmp = 0
      while (i < n) {
        const b = bytes[p]
        if (b === 9 || b === 10 || b === 13 || b === undefined) { cmp = -1; break }
        const c = word.charCodeAt(i)
        if (b !== c) { cmp = b - c; break }
        p++; i++
      }
      if (cmp === 0) { if (bytes[p] === 9) return p; cmp = 1 }
      if (cmp < 0) { let next = p; while (next < hi && bytes[next] !== 10) next++; lo = next + 1 }
      else hi = lineStart
    }
    return -1
  }
  has(word: string) { return this.findTab(word) >= 0 }
  get(word: string) {
    const tab = this.findTab(word)
    if (tab < 0) return undefined
    let end = tab + 1
    while (end < this.bytes.length && this.bytes[end] !== 10 && this.bytes[end] !== 13) end++
    return UTF8.decode(this.bytes.subarray(tab + 1, end))
  }
}

/** The built files, already read (lazy factories avoid startup cost for unused components). */
export interface Built {
  readonly lexicon: string | Uint8Array
  readonly align: Readonly<Record<string, Readonly<Record<string, number>>>> | (() => Readonly<Record<string, Readonly<Record<string, number>>>>)
  readonly model: Model | (() => Model | null) | null
  readonly homographs: Homographs | (() => Homographs | null) | null
}

type MultiTable<V> = { readonly map: Map<string, V>; readonly starts: Set<string>; readonly maxLen: number }
const indexMulti = <V>(map: Map<string, V>): MultiTable<V> => ({
  map,
  starts: new Set(Array.from(map.keys(), (k) => k.split(" ")[0]!)),
  maxLen: Math.max(1, ...Array.from(map.keys(), (k) => k.split(" ").length))
})

export class Phonemizer {
  private readonly built: Built
  private readonly lexicon: LexiconLookup
  private _aligner?: Aligner
  private _model?: Model | null
  private _homographs?: Homographs | null
  private _functions?: ReturnType<typeof functionWords>
  private _phrases?: MultiTable<ReturnType<typeof phrases> extends Map<string, infer V> ? V : never>
  private _exceptions?: ReturnType<typeof pronunciations>
  private _names?: MultiTable<ReturnType<typeof names> extends Map<string, infer V> ? V : never>
  private _letterNames?: Map<string, Phones>
  private _normalizer?: Normalizer
  // Two-generation bounded word cache: O(1) hits with zero Map mutations on read.
  private cache = new Map<string, readonly [Phones, string]>()
  private prevCache = new Map<string, readonly [Phones, string]>()

  constructor(built: Built) {
    this.built = built
    if (built.lexicon instanceof Uint8Array) {
      this.lexicon = new BinaryLexicon(built.lexicon)
    } else {
      const map = new Map<string, string>()
      for (const line of built.lexicon.split("\n")) {
        const clean = line.endsWith("\r") ? line.slice(0, -1) : line
        if (!clean) continue
        const tab = clean.indexOf("\t")
        if (tab < 0) throw new Error("lexicon.tsv: a line without a tab")
        map.set(clean.slice(0, tab), clean.slice(tab + 1))
      }
      this.lexicon = map
    }
  }

  private get aligner() { return (this._aligner ??= new Aligner(typeof this.built.align === "function" ? this.built.align() : this.built.align)) }
  private get model() { return this._model === undefined ? (this._model = typeof this.built.model === "function" ? this.built.model() : this.built.model) : this._model }
  private get homographs() { return this._homographs === undefined ? (this._homographs = typeof this.built.homographs === "function" ? this.built.homographs() : this.built.homographs) : this._homographs }
  private get functions() { return (this._functions ??= functionWords(TABLES["function_words.txt"])) }
  private get phrasesTable() { return (this._phrases ??= indexMulti(phrases(TABLES["phrases.txt"]))) }
  private get exceptions() { return (this._exceptions ??= pronunciations(TABLES["exceptions.txt"])) }
  private get namesTable() { return (this._names ??= indexMulti(names(TABLES["exceptions.txt"]))) }
  private get letterNames() { return (this._letterNames ??= new Map(Array.from(mapping(TABLES["letters.txt"]), ([k, v]) => [k, fromText(v)]))) }
  private get normalizer() {
    return (this._normalizer ??= new Normalizer(
      { abbreviations: TABLES["abbreviations.txt"], units: TABLES["units.txt"], chat: TABLES["chat.txt"], endings: TABLES["endings.txt"] },
      (word) => this.isWord(word)
    ))
  }

  // ---- single words ----

  private entry(word: string, entry: Entry): Phones {
    return entryPhones(word, entry, (spelling, symbols) => this.aligner.align(spelling, symbols))
  }

  /** Pronunciation from the exceptions or the dictionary. */
  private known(word: string): Phones | null {
    const exception = this.exceptions.get(word)
    if (exception) return this.entry(word, exception)
    const text = this.lexicon.get(word)
    return text !== undefined ? fromLexiconText(text) : null
  }

  /** A dictionary word that may be half of a compound: one also listed with a regular ending. */
  private ordinary(word: string): Phones | null {
    if (word.length < 3) return null
    let hasEnding = false
    for (let i = 0; i < ORDINARY_ENDINGS.length; i++) {
      if (this.lexicon.has(word + ORDINARY_ENDINGS[i]!)) { hasEnding = true; break }
    }
    return hasEnding ? this.known(word) : null
  }

  /** The unknown-word model, then the conversion rules, on one spelling. */
  private guess(word: string): Phones {
    if (this.model === null) return this.spell(word)
    const spelling = this.model.spellable(word)
    const symbols = this.model.predict(spelling, true)
    // An r with no vowel beside it is a syllable: write it as one ("okafor").
    const stressed = (symbol: string | undefined) => {
      if (!symbol) return false
      const c = symbol.charCodeAt(symbol.length - 1)
      return c === 48 || c === 49 || c === 50 // '0' | '1' | '2'
    }
    let anyStressed = false
    for (let k = 0; k < symbols.length; k++) {
      const symbol = symbols[k]
      if (symbol === "R" && !(k > 0 && stressed(symbols[k - 1])) && !(k + 1 < symbols.length && stressed(symbols[k + 1]))) {
        symbols[k] = "ER0"
        anyStressed = true
      } else if (stressed(symbol)) {
        anyStressed = true
      }
    }
    if (!anyStressed) return this.spell(word)
    return promote(convert(spelling, symbols, this.aligner.align(spelling, symbols)))
  }

  /** Letter names, joined: the last letter carries the main stress. */
  private spell(letters: string): Phones {
    const possessive = letters.toLowerCase().endsWith("'s")
    const named = [...(possessive ? letters.slice(0, -2) : letters).toLowerCase()].flatMap((c) => {
      const name = this.letterNames.get(c)
      return name ? [name] : []
    })
    const out = named.flatMap((name, index) => name.map(([phone, stress]) => [phone, stress && index < named.length - 1 ? 2 : stress] as const))
    return possessive && out.length ? plural(out) : out
  }

  /** True for a spelling the tables or the dictionary know (checks O(1) maps/cache before O(log N) lexicon search). */
  isWord(word: string): boolean {
    if (this.functions.has(word) || this.exceptions.has(word)) return true
    const cached = this.cache.get(word) ?? this.prevCache.get(word)
    if (cached !== undefined && cached[1] === "dictionary") return true
    return this.lexicon.has(word)
  }

  /** Names in "-leigh" said like "-ley", words in "-virus" put together from their parts. */
  private fromParts(word: string): readonly [Phones, string] | null {
    if (word.endsWith("'s") && word.length > 3) {
      const found = this.fromParts(word.slice(0, -2))
      return found && [plural(found[0]), found[1]]
    }
    if (LEIGH.search(word)) return this.word(LEIGH.sub(word, "ley"))
    for (const tail of VIRUS) {
      const second = word.endsWith(tail) && word.length - tail.length > 2 ? this.known(tail) : null
      if (second !== null) {
        const [first, source] = this.word(word.slice(0, -tail.length))
        return [promote(settleStress(compound(first, second))), source === "model" ? "model" : "ending"]
      }
    }
    return null
  }

  private putCache(word: string, value: readonly [Phones, string]) {
    if (this.cache.size >= WORD_CACHE_HALF) { this.prevCache = this.cache; this.cache = new Map() }
    this.cache.set(word, value)
    return value
  }

  /** The pronunciation of one spelling in lower case and where it came from. */
  private word(word: string): readonly [Phones, string] {
    let cached = this.cache.get(word)
    if (cached !== undefined) return cached
    cached = this.prevCache.get(word)
    if (cached !== undefined) return this.putCache(word, cached)
    let phones = this.known(word), source = "dictionary"
    if (phones === null) {
      phones = derive(word, (w) => this.known(w), (w) => this.ordinary(w))
      source = "ending"
      if (phones !== null) phones = settleStress(phones)
    }
    if (phones === null) {
      const found = this.fromParts(word)
      if (found) [phones, source] = found
    }
    if (phones === null && word.endsWith("'s") && word.length > 3) {
      phones = plural(this.guess(word.slice(0, -2)))
      source = "model"
    }
    if (phones === null) {
      phones = this.guess(word)
      source = "model"
    }
    return this.putCache(word, [phones, source] as const)
  }

  // ---- sentences ----

  private units(words: readonly Word[], places: readonly number[], written: readonly string[]): Unit[] {
    const units: Unit[] = []
    const { map: names, starts: nameStarts, maxLen: nameMax } = this.namesTable
    const { map: phrases, starts: phraseStarts, maxLen: phraseMax } = this.phrasesTable
    const functions = this.functions, exceptions = this.exceptions, homographs = this.homographs
    let index = 0
    while (index < words.length) {
      const token = words[index]!
      if (token.phones !== null) {
        units.push(unit(token.text, token.phones, "p", null, token.attach, "inline"))
      } else if (token.spell) {
        units.push(unit(token.text, this.spell(token.text), "p", null, token.attach, "letters"))
      } else {
        let size = nameStarts.has(token.text) ? this.multiWord(words, index, nameMax, names) : 0
        if (size) {
          const key = words.slice(index, index + size).map((w) => w.text)
          const entries = names.get(key.join(" "))!
          key.forEach((text, position) => units.push(unit(text, this.entry(text, entries[position]!), "p", null, token.attach && position === 0, "name")))
          index += size
          continue
        }
        size = phraseStarts.has(token.text) ? this.multiWord(words, index, phraseMax, phrases) : 0
        if (size) {
          const key = words.slice(index, index + size).map((w) => w.text)
          const joined = key.join(" ")
          const [kind, forms, final] = phrases.get(joined)!
          if (forms.length === 1) units.push(unit(joined, forms[0]!, kind, final, token.attach, "phrase"))
          else key.forEach((text, position) => units.push(unit(text, forms[position]!, kind, null, token.attach && position === 0, "phrase")))
          index += size
          continue
        }
        if (homographs && written.length && homographs.covers(token.text) && !exceptions.has(token.text)) {
          const [text, ending] = homographs.pronounce(token.text, written, places[index]!, token.attach)
          units.push(unit(token.text, ending ? plural(fromText(text)) : fromText(text), "c", null, token.attach, "homograph"))
        } else if (functions.has(token.text)) {
          const [kind, form, final] = functions.get(token.text)!
          units.push(unit(token.text, form, kind, final, token.attach, "function"))
        } else {
          const [phones, source] = this.word(token.text)
          units.push(unit(token.text, phones, "c", null, token.attach, source))
        }
      }
      index += 1
    }
    return units
  }

  private multiWord(words: readonly Word[], index: number, maxLen: number, table: ReadonlyMap<string, unknown>): number {
    if (words[index]!.phones !== null || words[index]!.spell) return 0
    for (let size = Math.min(maxLen, words.length - index); size > 1; size--) {
      let ok = true
      let key = words[index]!.text
      for (let k = 1; k < size; k++) {
        const w = words[index + k]!
        if (w.phones !== null || w.spell || w.attach) { ok = false; break }
        key += " " + w.text
      }
      if (ok && table.has(key)) return size
    }
    return 0
  }

  /** `(true, mark)` for punctuation, `(false, words)` for a run of words. */
  pieces(text: string): Piece[] {
    const stream: Token[] = this.normalizer.tokens(text)
    // The text as the homograph rules see it; a word given only as phones stands as "x".
    const written = stream.map((token) => (token.kind === "punct" ? token.mark : token.raw || token.text || "x"))
    const out: Piece[] = []
    const words: Word[] = []
    const places: number[] = []
    const flush = () => {
      if (!words.length) return
      const units = this.units(words, places, written)
      stressClause(units)
      joinClause(units)
      out.push([false, groups(units)])
      words.length = 0
      places.length = 0
    }
    stream.forEach((token, place) => {
      if (token.kind === "punct") {
        flush()
        out.push([true, token.mark])
      } else {
        words.push(token)
        places.push(place)
      }
    })
    flush()
    return out
  }
}
