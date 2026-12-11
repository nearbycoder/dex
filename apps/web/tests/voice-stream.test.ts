import assert from "node:assert/strict"
import { test } from "node:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { phraseStream, sentences, sentenceStream, speakable } from "../src/shared/voice.ts"

// Replies built from a small vocabulary, so sentence ends, Markdown marks, and the words between them meet often:
// sentences in several scripts, snake_case names, numbers, abbreviations (also inside inline marks), inline marks
// that open and close (or don't), tags and stray angle brackets, links and images (some with a mark inside), line
// structure (paragraphs, list items, headings, quotes, table rows, code fences), an address, and long run-on
// stretches that reach a clause pause.
const word = gen.constantFrom("Call", "then", "the", "Note", "This", "it", "matters", "a", "b", "lot", "Élise", "ça", "Qué", "x", "Done")
const name = gen.constantFrom("get_user", "set_user", "_id", "__init__", "a_b_c", "snake_case")
const number = gen.constantFrom("42.", "3.14", "7", "1.")
const stop = gen.constantFrom(".", "?", "!", "…", ",", ":", ";", ".\"", ".)", "?!", ".*", ".**", ".`", "._", "!~~", ".`)")
/** A sentence's end and the start of the next one, in several scripts. */
const sentenceBreak = gen.constantFrom(". Then", "? Élise", "! ¿Qué", "… Done", ".\" This", ".) Note", ". 42", "? ¡Ça")
const abbreviation = gen.constantFrom("Dr.", "No.", "e.g.", "J.", "St.", "U.S.")
/** Abbreviations after inline marks, some joined to the word before or with a closer after, and words that close marks. */
const markedAbbreviation = gen.constantFrom(
  "**Dr.", "*J.", "[e.g.", "`St.", "~~U.S.", "x*Dr.", "_Dr.", "`Dr`.", "[Dr](x).", "(Dr.)", "Dr.*)",
  "Smith**", "Smith*", "Smith_", "Smith`", "Smith~~", "Smith](x)"
)
const mark = gen.constantFrom("*", "**", "_", "__", "~~", "`", "```", "<", ">", "<b>", "</b>", "<br>", "[", "![", "](x)", "]", "(", ")", "|", "#", "¿", "¡", "“", "”", "'")
/** Tags, images and link addresses with a mark inside, which take that mark from emphasis or code around them. */
const taker = gen.constantFrom("<b `>", "<i *>", "![`](x)", "![_](x)", "[x](x`)", "<b ~~>")
/** Long stretches without a stop, so a run-on sentence reaches a clause pause. */
const runOn = gen.constantFrom(
  "and then the next thing after that one",
  "which matters a lot more than it seems at first,",
  "so the call goes on and on for a while, and then"
)
const line = gen.constantFrom("\n", "\n\n", "\n- ", "\n1. ", "\n# ", "\n> ", "\n| ", "\n```\n", "\n\n---\n\n")
const address = gen.constant("https://x.y/z")
const token = gen.frequency([
  [6, word],
  [2, name],
  [1, number],
  [4, stop],
  [3, sentenceBreak],
  [1, abbreviation],
  [2, markedAbbreviation],
  [4, mark],
  [1, taker],
  [2, line],
  [1, address],
  [3, runOn]
])
/** Most tokens are spaced; some touch, so marks attach to words ("*Note", "get_user`"). */
const piece = gen.tuple(token, gen.frequency([[5, gen.constant(" ")], [2, gen.constant("")]])).map(([text, space]) => text + space)
/** A reply, often long enough to stream in many steps (each length shrinks down to one piece). */
const reply = gen
  .frequency([
    [1, gen.array(piece, { minLength: 1, maxLength: 12 })],
    [2, gen.array(piece, { minLength: 1, maxLength: 60 })],
    [4, gen.array(piece, { minLength: 1, maxLength: 150 })]
  ])
  .map((pieces) => pieces.join(""))
/** Where the reply is cut as it streams in: any increasing prefixes, or every one. */
const arrival = gen.tuple(gen.bool(), gen.array(gen.int({ min: 0, max: 1000 }), { maxLength: 16 }))
/** A reply that streams in a character at a time. */
const EVERY_PREFIX: [boolean, number[]] = [true, []]
/** Long enough before its comma for a clause pause. */
const LONG = "Call the thing then the other thing and then the next thing and also the last thing for "

function prefixes(text: string, [everyOne, cuts]: [boolean, number[]]): number[] {
  if (everyOne) return Array.from({ length: text.length }, (_, index) => index + 1)
  return [...new Set(cuts.map((cut) => Math.floor((cut * text.length) / 1000)))].filter((end) => end > 0).sort((a, b) => a - b)
}

const HAS_WORD = /[\p{L}\p{N}]/u

/**
 * `parts` read `whole` once, in order: each is the next stretch of it, and nothing with a word in it is left between
 * them or after the last (stretches without a letter or digit, like a lone "…" line, aren't read).
 */
function readsOnce(parts: readonly string[], whole: string) {
  let at = 0
  for (const part of parts) {
    const found = whole.indexOf(part, at)
    assert.ok(found >= 0, `${JSON.stringify(part)} isn't next in ${JSON.stringify(whole.slice(at))} (read: ${JSON.stringify(parts)})`)
    assert.ok(!HAS_WORD.test(whole.slice(at, found)), `${JSON.stringify(whole.slice(at, found))} was skipped before ${JSON.stringify(part)} (read: ${JSON.stringify(parts)})`)
    at = found + part.length
  }
  assert.ok(!HAS_WORD.test(whole.slice(at)), `${JSON.stringify(whole.slice(at))} was never read (read: ${JSON.stringify(parts)})`)
}

propTest(
  "phraseStream: a streamed reply is read as its whole text, each word once, however it arrives",
  property(reply, arrival, (text, cuts, cx) => {
    const stream = phraseStream()
    const said: string[] = []
    for (const end of prefixes(text, cuts)) said.push(...stream.take(text.slice(0, end)))
    if (said.some((phrase) => /[,;:—–]$/.test(phrase))) cx.collect("a clause pause while streaming")
    said.push(...stream.rest(text))
    cx.collect(said.length > 1 ? "several phrases" : said.length === 1 ? "one phrase" : "nothing to say")
    cx.collect(text.length < 40 ? "short" : text.length < 120 ? "medium" : "long")
    for (const phrase of said) {
      assert.equal(phrase, phrase.trim())
      assert.match(phrase, HAS_WORD)
    }
    readsOnce(said, speakable(text))
  })
    .cover("a clause pause while streaming", 1)
    // The reviewed replies: names in code, emphasis around a sentence end, comparisons.
    .example(["Call `get_user` first. Then call `set_user` with the result. Done.", EVERY_PREFIX])
    .example(["*Note. This* matters a lot.", EVERY_PREFIX])
    .example(["Use a < b here. And then c > d holds.", EVERY_PREFIX])
    // Found: the end of a reply so far read as the end of the reply.
    .example(["42. Call Call Call Call Call Call Call ", EVERY_PREFIX])
    // Found: an open code fence or a table row took the mark where the reply so far ends.
    .example(["Call \n-  Call ``` ``` Call ", EVERY_PREFIX])
    .example([
      "Call Call Call Call Call Call Call \n|  https://x.y/z 42. | ``` " + "Call ".repeat(22) + "https://x.y/z \n```\n Call Call Call Call ",
      EVERY_PREFIX
    ])
    // Found: a `_` closed emphasis where the reply so far ends, before the word after it came.
    .example(["Call Call Call 42._] Call __ ", EVERY_PREFIX])
    // Found when planted: emphasis around a sentence end.
    .example(["*42. * ", EVERY_PREFIX])
    // Taking a mark away made a sentence end that a later image, tag or fence took back.
    .example(["Hi.*) y ![z*](u) end.", EVERY_PREFIX])
    .example(["x.`) y <b`> z.", EVERY_PREFIX])
    .example(["Call Call .`) Call Call Call Call ``` Call ``` Call.", EVERY_PREFIX])
    // A clause pause inside emphasis or code that more of the reply undid.
    .example([LONG + "*now, ![z*](u) more.", EVERY_PREFIX])
    .example([LONG + "x `a, b ```code``` done.", EVERY_PREFIX])
    .example(["https://x.y/z Call Call _id https://x.y/z Call which matters a lot more than it seems at first, _ ", EVERY_PREFIX])
    // Inline Markdown steps over an abbreviation's stop, so one doesn't bound a sentence's marks before a clause pause,
    // also once a code span or link that ends at it goes.
    .example(["**See Dr. Smith, " + LONG + "now, and more.** Done.", EVERY_PREFIX])
    .example(["*`Dr`. Smith, " + LONG + "now, and more* done.", EVERY_PREFIX])
    .example(["*[Dr](u). Smith, " + LONG + "now, and more* done.", EVERY_PREFIX])
    // But not when the word may join the one before (a link's end, a mark before a letter, a `_` that stays), a closer
    // follows the stop, or it's "No.": there more of the reply may still make it a sentence's end.
    .example(["[q](x![a)Dr. Smith](v) more.", EVERY_PREFIX])
    .example(["x*Dr. Smith ![z*](u) end.", EVERY_PREFIX])
    .example(["_*Dr. Smith <b *> more. Then.", EVERY_PREFIX])
    .example(["(*Dr.) Smith* more ![z*](u) end.", EVERY_PREFIX])
    .example(["**No. Smith** more ![z*](u) end.", EVERY_PREFIX])
)

propTest(
  "sentenceStream: a streamed reply is cut into the sentences of the whole, each once, however it arrives",
  property(reply, arrival, (text, cuts, cx) => {
    const stream = sentenceStream()
    const taken: string[] = []
    for (const end of prefixes(text, cuts)) taken.push(...stream.take(text.slice(0, end)))
    cx.collect(taken.length > 0 ? "sentences taken while streaming" : "nothing taken while streaming")
    assert.deepEqual([...taken, ...stream.rest(text)], sentences(speakable(text)))
  })
    // Found: a line still coming in that turned out to be a list item ("1. then"), also in a heading ("# 42. ").
    .example(["Call 42. \n1.  then ", EVERY_PREFIX])
    .example(["Call 42. \n#  42. ", EVERY_PREFIX])
    // Found: a tag at a line's start, taken away, made the line a list item.
    .example(["Call 42. \n <b `> 42. it ", EVERY_PREFIX])
    // Found when planted: code that starts with a space, closed by a backtick an image later took.
    .example(["Call .` Call ![`](x) ", EVERY_PREFIX])
    // Marks before the next word that may yet go: "No. *5*" and "Hi. *A".
    .example(["No. *5* is next. Then more.", EVERY_PREFIX])
    .example(["Hi. *A, ![z*](x) b. Then more.", EVERY_PREFIX])
    .example(["It costs 42. Then more.", EVERY_PREFIX])
    // Titles, abbreviations, and initials inside inline Markdown.
    .example(["See **Dr. Smith** today. Then [Dr. Who’s page](https://x.y/z). By *J. R. R. Tolkien*. Done.", EVERY_PREFIX])
    .example(["[_e.g. this](u) x. Then.", EVERY_PREFIX])
)

/** Text as `speakable` leaves it: words in several scripts, numbers, stops, abbreviations, line breaks. */
const prose = gen
  .array(
    gen
      .tuple(
        gen.frequency([[6, word], [1, number], [4, stop], [3, sentenceBreak], [1, abbreviation], [1, gen.constant("\n")]]),
        gen.frequency([[5, gen.constant(" ")], [2, gen.constant("")]])
      )
      .map(([text, space]) => text + space),
    { maxLength: 40 }
  )
  .map((pieces) => pieces.join(""))
/** A sentence's last word where the sentence does end: no title, Latin abbreviation, or initial. */
const lastWord = gen.constantFrom("Call", "then", "No", "a", "x", "matters", "Élise", "lot", "Done", "ça")
const sentenceEnd = gen.constantFrom(".", "?", "!", "…", ".\"", ".)", "?!", "!”", ".’")
/** A sentence's first word, in several scripts, after an opening quote, bracket, `¿` or `¡`. */
const firstWord = gen.constantFrom("Call", "Note", "This", "Élise", "¿Qué", "¡Ça", "Done", "Über", "“Then", "(Note", "\"It")

propTest(
  "sentences: each word is in one sentence, once and in order, and each sentence is trimmed and has a word",
  property(reply, (text) => {
    const parts = sentences(text)
    for (const part of parts) {
      assert.equal(part, part.trim())
      assert.match(part, HAS_WORD)
    }
    readsOnce(parts, text.replace(/\s+/g, " ").trim())
  })
)

propTest(
  "sentences: text joined at a sentence end splits there, and each side as it does alone",
  property(prose, lastWord, sentenceEnd, firstWord, prose, (before, last, end, first, after) => {
    const head = `${before} ${last}${end}`
    const tail = `${first} ${after}`
    assert.deepEqual(sentences(`${head} ${tail}`), [...sentences(head), ...sentences(tail)])
  })
    .example(["Is it raining?", "No", ".", "It", "is sunny."])
    .example(["Pick option", "b", ".", "Then", "go."])
    .example(["Il est", "là", ".", "Élise", "arrive."])
    .example(["", "Gracias", "!", "¿Qué", "tal?"])
)

/** What a phrase stream reads of `reply` when it streams in a character at a time. */
function streamed(reply: string): string[] {
  const stream = phraseStream()
  const said: string[] = []
  for (let end = 1; end <= reply.length; end++) said.push(...stream.take(reply.slice(0, end)))
  return [...said, ...stream.rest(reply)]
}

test("the reviewed replies are read whole, each word once, however they stream in", () => {
  assert.deepEqual(streamed("Call `get_user` first. Then call `set_user` with the result. Done."), [
    "Call get_user first.",
    "Then call set_user with the result.",
    "Done."
  ])
  // Emphasis doesn't span a sentence end, so its marks stay rather than swallow the sentence after it.
  assert.deepEqual(streamed("*Note. This* matters a lot."), ["*Note.", "This* matters a lot."])
  assert.deepEqual(streamed("Use a < b here. And then c > d holds."), ["Use a < b here.", "And then c > d holds."])
})

test("names keep their underscores, and a comparison isn't a tag", () => {
  assert.equal(speakable("Call get_user and set_user, or snake_case_word."), "Call get_user and set_user, or snake_case_word.")
  assert.equal(speakable("If a < b and c > d, swap them."), "If a < b and c > d, swap them.")
  assert.equal(speakable("Some _emphasis_ and <b>bold</b> text."), "Some emphasis and bold text.")
  assert.equal(speakable("- **Bold.**\n1. Run `ls.`"), "Bold.\nRun ls.")
})

test("a sentence that ends in a number is read as soon as a space follows it", () => {
  const phrases = phraseStream()
  assert.deepEqual(phrases.take("It costs 42. "), ["It costs 42."])
  assert.deepEqual(phrases.take("It costs 42. Then"), [])
  const sentenceCuts = sentenceStream()
  assert.deepEqual(sentenceCuts.take("It costs 42. T"), ["It costs 42."])
  assert.deepEqual(sentenceCuts.rest("It costs 42. Then more."), ["Then more."])
})

test("a reply that is rewritten rather than continued isn't read again", () => {
  const stream = phraseStream()
  assert.deepEqual(stream.take("Call get_user first. Then"), ["Call get_user first."])
  assert.deepEqual(stream.take("Call getuser first. Then more. Done"), ["Then more."])
  assert.deepEqual(stream.rest("Call getuser first. Then more. Done."), ["Done."])
})

test("a title, a Latin abbreviation, or an initial inside inline Markdown is read without the marks", () => {
  assert.equal(speakable("See **Dr. Smith** today."), "See Dr. Smith today.")
  assert.equal(speakable("Read [Dr. Smith’s page](https://x.y/z) now."), "Read Dr. Smith’s page now.")
  assert.equal(
    speakable("Try **e.g. this**, [i.e. that](u), *J. R. R. Tolkien*, `vs. x`, and ~~U.S. law~~."),
    "Try e.g. this, i.e. that, J. R. R. Tolkien, vs. x, and U.S. law."
  )
  assert.equal(speakable("*“Dr. Who” by Prof. X* and _see Dr. Smith_."), "“Dr. Who” by Prof. X and see Dr. Smith.")
  // After a character outside the BMP that can't join the word, too.
  assert.equal(speakable("😀*Dr. Smith* and **𝐀. Smith** go."), "😀Dr. Smith and 𝐀. Smith go.")
  // The same as they stream in.
  assert.deepEqual(streamed("See **Dr. Smith** today. Then more."), ["See Dr. Smith today.", "Then more."])
  assert.deepEqual(streamed("Read [Dr. Smith’s page](https://x.y/z) now."), ["Read Dr. Smith’s page now."])
  assert.deepEqual(sentences(speakable("See **Dr. Smith** today. Then more.")), ["See Dr. Smith today.", "Then more."])
})

test("a stop that more of a reply may still make a sentence's end keeps bounding inline Markdown", () => {
  // "No." depends on what follows, a stop before a closer ends a sentence, and a word that may join the one before
  // ("xDr.", or after a `_` that stays) isn't an abbreviation.
  assert.equal(speakable("**No. 5** wins."), "**No. 5** wins.")
  assert.equal(speakable("*(see Dr.) Then* more."), "*(see Dr.) Then* more.")
  assert.equal(speakable("x*Dr. Smith* and __e.g. this__."), "x*Dr. Smith* and __e.g. this__.")
  // A letter or digit outside the BMP joins it too.
  assert.equal(speakable("x𝐀*Dr. Smith* and 𝟎**Dr. Who** go."), "x𝐀*Dr. Smith* and 𝟎**Dr. Who** go.")
})

test("a long sentence isn't cut at a pause while its marks may still change, past an abbreviation too", () => {
  // Until the bold closes, more of the reply could still pair its marks another way; then the sentence is cut there.
  assert.deepEqual(streamed("**See Dr. Smith, " + LONG + "now, and more.** Done."), [`See Dr. Smith, ${LONG}now,`, "and more.", "Done."])
})
