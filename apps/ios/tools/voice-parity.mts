// Writes the iOS voice parity fixture (DexKit/Tests/DexCoreTests/Fixtures/Voice/voice-parity.json, which DexCore's
// VoiceTextTests compare against) from the web's own apps/web/src/shared/voice.ts: sentence splitting, the full stop,
// what of Markdown is read aloud, the sentence stream fed a word at a time, both streams fed a UTF-16 unit at a time,
// and the voice picked from an id.
// It needs nothing installed. Run from the repo root:  node apps/ios/tools/voice-parity.mts
//
// For a wider check it also writes random replies from the web property's vocabulary (apps/web/tests/voice-stream.test.ts)
// with what the web makes of them, which the opt-in VoiceTextTests.randomRepliesMatchTheWeb compares DexCore against:
//   node apps/ios/tools/voice-parity.mts random <count> <seed> <out.json>
//   cd apps/ios/DexKit && VOICE_RANDOM_PARITY=<absolute path of out.json> swift test --filter VoiceTextTests/randomRepliesMatchTheWeb
import { writeFileSync } from "node:fs"
import { finished, LEGACY_VOICE_MAP, phraseStream, sentences, sentenceStream, speakable, voiceOf } from "../../web/src/shared/voice.ts"

const FIXTURE = new URL("../DexKit/Tests/DexCoreTests/Fixtures/Voice/voice-parity.json", import.meta.url)

const LONG = "Call the thing then the other thing and then the next thing and also the last thing for "

/** `sentences` of each, and the full stop (`finished`) too. */
const texts = [
  "Hello! This is tiny voca, a small text to speech model that runs on a phone or in a browser.",
  "Mr. Smith went to Washington. He met Dr. Jones at 3 p.m. today.",
  "The meeting moved to 3:30 pm on March 14th, so we have about 45 minutes left.",
  "J. R. R. Tolkien wrote books. They're long!",
  "It costs $3.50. Is that ok? \"Yes,\" she said. (Really.) [Note] 42 is the answer.",
  "Wait… what? No way!",
  "e.g. this one. i.e. that one. Prof. X is here. etc. and more",
  "   lots   of\n\nspace\there.   Next one.  ",
  "see you :)",
  "ok 👍",
  "Done, ",
  "Hmm,",
  "Really?!",
  "He said \"stop.\"",
  "Ends with a quote'",
  "(parenthetical)",
  "word…",
  "list:",
  "a ;",
  "Café. Über alles. Ça va? Éclair time.",
  "No. 5 is next. Inc. stuff. vs. them.",
  "U.S. policy changed. A. B. Smith arrived.",
  "...",
  "",
  "?! ...",
  "Number 1. Number 2.",
  "Version 2.0 is out. Get it now.",
  "She said: \"Hi.\" Then left.",
  "first sentence.second sentence. Third",
  "Smiley :) Next sentence here.",
  "Emoji 🎉. Done.",
  "‘Quoted’ text. Another one.",
  "a.m. meeting. ok",
  "Is it raining? No. It is sunny.",
  "No. 5 is next. NO. It isn't. no. 7 is too.",
  "No. *5* is next. Then more.",
  "Pick option b. Then go. Plan A. Then B.",
  "Il est là. Élise arrive. Ça va.",
  "¿Qué tal? ¡Muy bien! Gracias.",
  "He said “hi.” Then left. She said ‘bye.’ Then went.",
  "It costs 42. Then more. Version 2. 3 is next.",
  "Hi. **Bold** start. Hi. `code` start. Hi. _Emph_ start.",
  // Line ends JavaScript and ICU read differently.
  "One.\u0085Two. Three.\u2028Four.\fFive.\u000bSix.\ufeffSeven.",
  "Ask Dr. Smith. Then e.g. this. MR. BIG came. St. Louis.",
  "…",
  ". ! ?",
  // Abbreviations inside inline marks, which `speakable` reads without the marks.
  "See **Dr. Smith** today. Then *J. R. R. Tolkien* left. [e.g. this](u) too."
]

/** More for `finished`: marks after the last word. */
const finishes = ["Run `ls.`", "**Bold.**", "~~done.~~", "_x._", "see `it`", "Done!*"]

/** `speakable` of each, and `sentences` of that. */
const markdown = [
  "# Heading\nSome **bold** and *italic* and __under__ and ~~strike~~ text.",
  "Here's code:\n```js\nconst x = 1\n```\nAnd after.",
  "Unclosed code:\n```\nnever ends",
  "| a | b |\n|---|---|\n| 1 | 2 |\nAfter table.",
  "An ![image](http://x/y.png) and a [link](https://example.com) here.",
  "Visit https://example.com/path?q=1 now. Or http://foo.bar.",
  "Inline `code` here, and <b>html</b> tags, <Card title=\"x\"/>.",
  "- first item\n- second item.\n* third\n+ fourth!\n1. one\n2) two",
  "> quoted line\n> another\nNormal",
  "  ## Spaced heading  \ntext",
  "####### seven hashes",
  "Paragraph one.\n\n\n\nParagraph two.",
  "snake_case_word and 2*3*4 math and **bold with *nested* inside**",
  "Tabs\tand    spaces   collapse.",
  "Line with trailing spaces   \nnext line",
  "- item with smile :)\n- item ending in comma,",
  "**Bold.** Then more. _Emph_ end",
  "Text with <br> and a <a href='x'>link</a>.",
  "Unclosed [bracket and (paren",
  "1. Step one\n2. Step two\n3. Step three",
  "",
  "   \n  \n",
  "A list:\n\n- apples\n- pears\n\nThat's all.",
  "Use `npm run dev` then open http://localhost:5173.",
  "~~gone~~ and *still here* and * not emphasis *",
  "Header\n===\nUnderline style",
  // The reviewed replies, what the web's properties found, and line ends JavaScript and ICU read differently.
  "Call `get_user` first. Then call `set_user` with the result. Done.",
  "*Note. This* matters a lot.",
  "Use a < b here. And then c > d holds.",
  "If a < b and c > d, swap them.",
  "snake_case and get_user and __init__ and _id stay, but _this_ and __that__ go.",
  "Some _emphasis_ and <b>bold</b> text.",
  "- **Bold.**\n1. Run `ls.`",
  "- An image ![x](y)\n- A tag <br>",
  "x.`) y <b`> z.",
  "Hi.*) y ![z*](u) end.",
  "Call Call .`) Call Call Call Call ``` Call ``` Call.",
  "Call 42. \n <b `> 42. it ",
  "Nested [see *this.* now](x) and [a link](u) and [ spaced](u).",
  "~~gone~~ and ~~ kept ~~ and **a. b** and *a.* b",
  "Line one\r\n# Heading\r\n- item\r\n| a | b |\r\nEnd.",
  "Para\u2028# Heading\u2029- item\u2028> quote",
  "Text\f# Heading\u000b- item\u0085- item\u0085> quote",
  "| a |\r\n| b |\r\nAfter the table.",
  "<Card title=\"x\"/> and <a href='x'>link</a> and a<b and 3 < 4 > 2.",
  "`a. b` and `` and ` spaced` and `x`.",
  "# 1. Heading\n## - Dash\n1) One\n2. Two\n+ Plus\n10. Ten",
  "Unclosed ```code\nmore code",
  "Price: 2*3 = 6, and 4*5*6. **Bold** done.",
  // A title's, a Latin abbreviation's, or an initial's stop inside inline Markdown, which is read without its marks.
  "See **Dr. Smith** today.",
  "Read [Dr. Smith’s page](https://x.y/z) now.",
  "Try **e.g. this**, [i.e. that](u), *J. R. R. Tolkien*, `vs. x`, and ~~U.S. law~~.",
  "*“Dr. Who” by Prof. X* and _see Dr. Smith_. ![Dr. Who](x.png) and <b title=\"Mr. X\">hi</b> go.",
  "`Dr`. Smith and [Dr](u). Smith and *ST. Louis* and **MR. BIG**, *a.m. or p.m.*, ~~É. Brontë~~.",
  // A stop that more of a reply may still make a sentence's end keeps bounding them.
  "**No. 5** wins. *(see Dr.) Then* more. x*Dr. Smith* and __e.g. this__ and _e.g. that_.",
  "[q](x![a)Dr. Smith](v) more. x*Dr. Smith ![z*](u) end. (*Dr.) Smith* more ![z*](u) end.",
  "[_e.g. this](u) x. Then. **No. Smith** more ![z*](u) end. _*Dr. Smith <b *> more. Then.",
  // Outside the BMP: after a letter or digit, which joins the word, and after a character that doesn't.
  "x𝐀*Dr. Smith* and 𝟎**Dr. Who** go. 😀*Dr. Smith* and **𝐀. Smith** go. x **𝐀𝐁. Smith** y."
]

/** Replies streamed in a UTF-16 unit at a time, through both streams (each must stay in the BMP). */
const streamed = [
  "Call `get_user` first. Then call `set_user` with the result. Done.",
  "*Note. This* matters a lot.",
  "Use a < b here. And then c > d holds.",
  "42. Call Call Call Call Call Call Call ",
  "Call \n-  Call ``` ``` Call ",
  "Call Call Call Call Call Call Call \n|  https://x.y/z 42. | ``` " + "Call ".repeat(22) + "https://x.y/z \n```\n Call Call Call Call ",
  "Call Call Call 42._] Call __ ",
  "*42. * ",
  "Hi.*) y ![z*](u) end.",
  "x.`) y <b`> z.",
  "Call Call .`) Call Call Call Call ``` Call ``` Call.",
  LONG + "*now, ![z*](u) more.",
  LONG + "x `a, b ```code``` done.",
  "https://x.y/z Call Call _id https://x.y/z Call which matters a lot more than it seems at first, _ ",
  "Call 42. \n1.  then ",
  "Call 42. \n#  42. ",
  "Call 42. \n <b `> 42. it ",
  "Call .` Call ![`](x) ",
  "No. *5* is next. Then more.",
  "Hi. *A, ![z*](x) b. Then more.",
  "It costs 42. Then more.",
  "Hey Josh! Ask Dr. Smith today. Thanks!",
  "I looked through the whole repository this morning and went over every one of the failing tests, and the problem turns out to be a stale cache in the build step. After that I went back over the logs from the last three nights one by one, and every failure lines up with the cache being restored from the wrong branch, so the fix is to key it on the branch.",
  "# Plan\n\n1. Install the **tools**.\n2. Run `npm test`, then fix what fails.\n\n> Note: it may take a while.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee [the docs](https://x.y) or https://x.y/z for more. Done!",
  "The first paragraph says what happened this morning, in enough words to make it long. It ends here.\n\nThe second paragraph goes on about what comes next, also long enough to matter for the cut. It ends too.\n\n```\ncode that isn't read\n```\n\nThe third paragraph is the last one. Bye.",
  "Il est là. Élise arrive. ¿Qué tal? ¡Muy bien! Ça va.",
  "Line one\r\nLine two.\r\n- item\r\nEnd.",
  // Abbreviations inside inline marks, and a long sentence whose marks may still change past one.
  "See **Dr. Smith** today. Then more.",
  "Read [Dr. Smith’s page](https://x.y/z) now.",
  "See **Dr. Smith** today. Then [Dr. Who’s page](https://x.y/z). By *J. R. R. Tolkien*. Done.",
  "**See Dr. Smith, " + LONG + "now, and more.** Done.",
  "*`Dr`. Smith, " + LONG + "now, and more* done.",
  "*[Dr](u). Smith, " + LONG + "now, and more* done.",
  "x*Dr. Smith ![z*](u) end.",
  "(*Dr.) Smith* more ![z*](u) end.",
  "**No. Smith** more ![z*](u) end.",
  "_*Dr. Smith <b *> more. Then.",
  "[q](x![a)Dr. Smith](v) more.",
  "[_e.g. this](u) x. Then."
]

/** Replies streamed in a word at a time, through the sentence stream. */
const wordStreamed = [
  "Hi there! I'm doing well. How about you",
  "Sure. Here's a **short** answer to “Hi, how are you?”. ",
  "First sentence. Second sentence! Third one? Fourth",
  "# Plan\n- Wake up\n- Code\n\nThat's it. Bye",
  ...streamed
]

/** Ids without a voice of their own, which get one from the id. */
const ids = ["muse-abc123", "atlas-x9", "c-1", "sage", "rex-42", "", "ünïcødé", "😀-emoji", "a", "zzzzzzzzzzzzzzzzzzzz"]
/** The table keeps the legacy ids it was written with (F2, M2), which VoiceTextTests map to presets (`Voice.legacyMap`). */
const legacyIds = Object.fromEntries(Object.entries(LEGACY_VOICE_MAP).map(([legacy, preset]) => [preset, legacy]))

/** The sentence stream fed a word at a time, as VoiceTextTests.streamsMatchTheWeb does: each take, then the rest. */
function wordTakes(input: string): string[][] {
  const stream = sentenceStream()
  const words = input.split(" ")
  const taken = words.map((_, index) => stream.take(words.slice(0, index + 1).join(" ")))
  taken.push(stream.rest())
  return taken
}

interface Said {
  at: number
  said: string[]
}

/** A stream fed prefixes of `input` (every one, or those `ends` long): what each take said, by the prefix's length, and then the rest (at the length + 1). */
function unitTakes(make: () => { take(text: string): string[]; rest(text?: string): string[] }, input: string, ends?: number[]): Said[] {
  // Swift cuts a reply into prefixes as UTF-16 units too, and a cut between surrogates reads differently there.
  if (/[\uD800-\uDFFF]/.test(input)) throw new Error(`fed a code unit at a time, ${JSON.stringify(input)} must stay in the BMP`)
  const stream = make()
  const out: Said[] = []
  for (const at of ends ?? Array.from({ length: input.length }, (_, index) => index + 1)) {
    const said = stream.take(input.slice(0, at))
    if (said.length) out.push({ at, said })
  }
  const said = stream.rest()
  if (said.length) out.push({ at: input.length + 1, said })
  return out
}

/** JSON with the characters that don't show (line and paragraph separators, NEL, BOM, odd spaces) written escaped. */
function json(value: unknown, indent?: number): string {
  const codes = [0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xe000, 0xfeff]
  const hidden = new RegExp(`[${codes.map((code) => String.fromCharCode(code)).join("")}]`, "g")
  return JSON.stringify(value, null, indent).replace(hidden, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

function fixture() {
  const value = {
    sentences: texts.map((input) => ({ input, output: sentences(input) })),
    finished: [...texts, ...finishes].map((input) => ({ input, output: finished(input) })),
    speakable: markdown.map((input) => ({ input, output: speakable(input) })),
    pipeline: markdown.map((input) => ({ input, output: sentences(speakable(input)) })),
    streams: wordStreamed.map((input) => ({ input, output: wordTakes(input) })),
    sentenceStreams: streamed.map((input) => ({ input, output: unitTakes(sentenceStream, input) })),
    phraseStreams: streamed.map((input) => ({ input, output: unitTakes(phraseStream, input) })),
    voices: ids.map((input) => {
      const voice = voiceOf({ id: input, voice: null })
      return { input, output: legacyIds[voice] ?? voice }
    })
  }
  writeFileSync(FIXTURE, json(value, 1) + "\n")
  console.log("Voice parity fixture written to", FIXTURE.pathname, Object.fromEntries(Object.entries(value).map(([key, list]) => [key, list.length])))
}

/** A seeded generator (mulberry32): the same replies for the same seed. */
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** `count` random replies from the web property's vocabulary, with what the web makes of each, cut as they stream in. */
function random(count: number, seed: number, out: string) {
  const next = mulberry32(seed)
  const pick = <T,>(list: readonly T[]) => list[Math.floor(next() * list.length)]!
  const weighted = <T,>(list: readonly [number, () => T][]) => {
    let roll = next() * list.reduce((sum, [weight]) => sum + weight, 0)
    for (const [weight, make] of list) if ((roll -= weight) < 0) return make()
    return list[list.length - 1]![1]()
  }
  const word = ["Call", "then", "the", "Note", "This", "it", "matters", "a", "b", "lot", "Élise", "ça", "Qué", "x", "Done"]
  const name = ["get_user", "set_user", "_id", "__init__", "a_b_c", "snake_case"]
  const number = ["42.", "3.14", "7", "1."]
  const stop = [".", "?", "!", "…", ",", ":", ";", ".\"", ".)", "?!", ".*", ".**", ".`", "._", "!~~", ".`)"]
  const sentenceBreak = [". Then", "? Élise", "! ¿Qué", "… Done", ".\" This", ".) Note", ". 42", "? ¡Ça"]
  const abbreviation = ["Dr.", "No.", "e.g.", "J.", "St.", "U.S."]
  const markedAbbreviation = [
    "**Dr.", "*J.", "[e.g.", "`St.", "~~U.S.", "x*Dr.", "_Dr.", "`Dr`.", "[Dr](x).", "(Dr.)", "Dr.*)",
    "Smith**", "Smith*", "Smith_", "Smith`", "Smith~~", "Smith](x)"
  ]
  const mark = ["*", "**", "_", "__", "~~", "`", "```", "<", ">", "<b>", "</b>", "<br>", "[", "![", "](x)", "]", "(", ")", "|", "#", "¿", "¡", "“", "”", "'"]
  const taker = ["<b `>", "<i *>", "![`](x)", "![_](x)", "[x](x`)", "<b ~~>"]
  const runOn = ["and then the next thing after that one", "which matters a lot more than it seems at first,", "so the call goes on and on for a while, and then"]
  // Line ends JavaScript and ICU read differently are in here too, beyond the web property's.
  const line = ["\n", "\n\n", "\n- ", "\n1. ", "\n# ", "\n> ", "\n| ", "\n```\n", "\n\n---\n\n", "\r\n", "\u2028", "\f# ", "\u0085- "]
  const token = () =>
    weighted<string>([
      [6, () => pick(word)],
      [2, () => pick(name)],
      [1, () => pick(number)],
      [4, () => pick(stop)],
      [3, () => pick(sentenceBreak)],
      [1, () => pick(abbreviation)],
      [2, () => pick(markedAbbreviation)],
      [4, () => pick(mark)],
      [1, () => pick(taker)],
      [2, () => pick(line)],
      [1, () => "https://x.y/z"],
      [3, () => pick(runOn)]
    ])
  const cases = []
  for (let index = 0; index < count; index++) {
    const pieces = 1 + Math.floor(next() * weighted<number>([[1, () => 12], [2, () => 60], [4, () => 150]]))
    const input = Array.from({ length: pieces }, () => token() + (next() < 5 / 7 ? " " : "")).join("")
    // Every prefix, or a few at random.
    const ends = next() < 0.3 && input.length <= 300
      ? Array.from({ length: input.length }, (_, at) => at + 1)
      : [...new Set(Array.from({ length: Math.floor(next() * 16) }, () => Math.floor(next() * input.length) + 1))].sort((a, b) => a - b)
    cases.push({
      input,
      ends,
      speakable: speakable(input),
      sentences: sentences(input),
      pipeline: sentences(speakable(input)),
      finished: finished(input),
      sentenceStream: unitTakes(sentenceStream, input, ends),
      phraseStream: unitTakes(phraseStream, input, ends)
    })
  }
  writeFileSync(out, json(cases))
  console.log(`${cases.length} random replies written to ${out}`)
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === undefined) fixture()
else if (mode === "random" && rest.length === 3) random(Number(rest[0]), Number(rest[1]), rest[2]!)
else throw new Error("usage: node apps/ios/tools/voice-parity.mts [random <count> <seed> <out.json>]")
