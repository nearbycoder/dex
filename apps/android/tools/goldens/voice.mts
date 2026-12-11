// Writes the voice goldens (core/model's VoiceTest compares against them) from the web's own apps/web/src/shared/voice.ts:
// sentence splitting, the full stop, what of Markdown is read aloud (whole and while it streams), the streaming cuts into
// sentences and into a call's phrases, and the voice picked from an id.
// It needs nothing installed. Run from the repo root:  node apps/android/tools/goldens/voice.mts
import { mkdirSync, writeFileSync } from "node:fs"
import { finished, phraseStream, sentences, sentenceStream, speakable, speakableSoFar, voiceOf } from "../../../web/src/shared/voice.ts"

const OUT = new URL("../../core/model/src/test/resources/golden/", import.meta.url)
mkdirSync(OUT, { recursive: true })
const write = (name: string, value: unknown) => writeFileSync(new URL(name, OUT), JSON.stringify(value, null, 1) + "\n")

const texts = [
  "",
  "   ",
  "Hello! This is tiny voca, a small text to speech model that runs on a phone or in a browser.",
  "The meeting moved to 3:30 pm on March 14th, so we have about 45 minutes left.",
  "Did you really think I would forget your birthday? Hey you. What are we making today?",
  "Mr. Smith met Dr. Jones at 5 p.m. on St. Patrick's Day. They talked.",
  "I paid $3.50 for coffee. It was e.g. too much, i.e. a rip-off. Then J. R. R. Tolkien walked in.",
  "She said \"Stop!\" Then she left. (Really.) [Yes.] 'Okay.' Done",
  "Wait… what? No way!! Really?! 42 is the answer. 7 dwarfs.",
  "lowercase after a stop. still one sentence? yes. Yes it is.",
  "MR. BIG arrived. Vs. the rest. etc. And more. no. 5 is a number. Inc. Ltd. Co. done.",
  "Ends without a mark",
  "😀 🎉 ... !!!",
  "Tabs\tand\nnewlines\r\nand nbsp separators. Next one.",
  "A. B. C. D.",
  "U.S. troops arrived. The U.K. too.",
  "It costs 1.5 million. Version 2.0 shipped. Okay.",
  "“Smart quotes.” “Next.” ’Tis fine.",
  "Hello.World. No space after stops.Next.",
  "Élise est arrivée. Ölçüm tamam. ¿Qué pasa? ¡Hola! Ça va. 東京. Δέλτα.",
  "No. It's sunny. Is it No. 5 or No. **6**? No. 7 wins. Say no. Then go. no.",
  "Ask J. Doe. Then É. Brontë. Then a. b. c. done. Then X. Æ. Ø. Done.",
  "Hi. **Bold** starts here. _Under_ too. `Code` too. ~~Gone~~ now. *Stars.* Next.",
  "Mr. Smith left. MRS. Jones came. Prof. X. Y. Zed met E.G. Marshall.",
  "„Quoted.“ «Guillemets.» ‘Single.’ Done.",
  "See **Dr. Smith** today. Then *J. R. R. Tolkien* left. [e.g. this](u) too."
]

const finishes = [
  "",
  "   ",
  "Hello",
  "Hello.",
  "Hello!",
  "Hello?",
  "Hello…",
  "Hello,",
  "Hello;",
  "Hello:",
  "Hello.\"",
  "Hello!”",
  "Hello?)",
  "(Hello.)",
  "Hello.»",
  "see you :)",
  "see you ;",
  "see you ,",
  "see you :",
  "see you ...",
  "see you !?",
  "see you 😀",
  "see you 🎉!",
  "trailing   ",
  "trailing.   ",
  "  leading words",
  "multi\nline\nend",
  "x",
  "42",
  "42.",
  "end ’",
  "quote\"",
  "she said “hi”"
]

const markdown = [
  "# Heading\n\nSome **bold** and *italic* and __under__ and _em_ and ~~strike~~ text.",
  "Here is code:\n\n```js\nconst x = 1\n```\n\nAnd after it.",
  "Unclosed code\n```python\nprint('hi')",
  "| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter the table.",
  "An image ![alt text](https://example.com/a.png) and a [link to docs](https://docs.example.com/x) here.",
  "Raw url https://example.com/path?x=1 and http://foo.bar too.",
  "Inline `code` stays as code text. <Card title=\"x\" /> gone. <b>bold</b>",
  "- first item\n- second item.\n* third, \n+ fourth :)\n1. numbered\n2) also numbered!\n10. tenth",
  "> quoted line\n> another\n>no space",
  "   ## Indented heading\n####### seven hashes\n#nospace",
  "Line one\n\n\n\nLine two   with    spaces\t\ttabs",
  "**unclosed bold and *mixed* marks\n_a_b_c_ snake_case_name file_name.txt",
  "Text with a footnote[^1].\n\n[^1]: The note.",
  "  \n  leading and trailing whitespace  \n  ",
  "- \n-  \n- item with `code` and [link](x)",
  "Heading\n===\n\nSetext heading above.",
  "Emoji 😀 and **bold 😀** and numbers 3.14.",
  "Mixed\r\nline\rendings here done",
  "1. Step one: open the app\n2. Step two: tap Call\n3. Say hi",
  "A list:\n\n- apples\n- pears\n\nThat's it",
  "Use `get_user` and snake_case_name, or __init__ and _private_ names, and *x*_y_.",
  "If a < b and c > d, it holds. <b>Bold</b> and <Card x=\"1\"/> go. 3 <5 and 7> 2.",
  "A sentence ends here.* Then **bold starts. And ends** later. _Under. Lines_ too.",
  "[see *this.* now](x) and [Next. Link](y) and ![Alt. Text](z.png) done. [ spaced](q) [x] (y).",
  "A `stray backtick. Then more `code` here. And `x.`) y` stays. ``double`` too.",
  "> # Quoted heading\n> - quoted item\n![img](a.png) # not a heading\n<b>#</b> no heading",
  "No. **5** wins. *Emphasis.* Next. **Bold. Two** sentences.",
  "# 1. Intro\n\n1. First\n2. Second\n- [Link](x) item\n* `code` item",
  "Tail with *unclosed emphasis. And a sentence after. ~~Strike~~ and ~single~ tildes.",
  "Wrapped **bold\nacross lines** and _under\nlines_ stay marked.",
  "An image ![x](https://a.b/c.png \"title\") and a [link](https://x.y \"T\") inline.",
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

/** A reply streaming in pieces, as a call reads it: what each `take` returns, then `rest`. */
const streams = [
  "Hello there. How are you doing today? I hope you're well! Let's get started.",
  "# Plan\n\nFirst, we **open** the app. Then we tap [Call](x). Finally, we talk.\n\n```js\ncode()\n```\n\nDone.",
  "Dr. Smith is here. He says hi. Mr. Brown too",
  "One. Two. Three",
  "- one item\n- two item\n\nAfter the list. End.",
  "Hi there. **Bold move.** Next one. `code.` More text here. [A link. With stops](x) Done.",
  "1. First step\n2. Second step\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter the table. ```js\nx()\n``` End.",
  "No. 5 is next. No. It isn't. ¿Qué? Élise said so. J. R. Bob left.",
  "## Heading one\n\nSome text. And *more emphasis here.* Then a list:\n\n- alpha\n- beta\n\n> Quote. Ends.\n\nBye.",
  "The first paragraph says what happened this morning, in enough words to make it long. It ends here.\n\nThe second paragraph goes on about what comes next, also long enough to matter for the cut. It ends too.\n\n```\ncode that isn't read\n```\n\nThe third paragraph is the last one. Bye.",
  "See **Dr. Smith** today. Then [Dr. Who’s page](https://x.y/z). By *J. R. R. Tolkien*. Done.",
  "x*Dr. Smith ![z*](u) end. (*Dr.) Smith* more ![z*](u) end. **No. Smith** more ![z*](u) end.",
  "_*Dr. Smith <b *> more. Then [q](x![a)Dr. Smith](v) more. [_e.g. this](u) x. Then."
]

const LONG = "Call the thing then the other thing and then the next thing and also the last thing for "

/** Replies a call reads: the streams above, and long run-on sentences a call splits at a clause pause. */
const phraseTexts = [
  ...streams,
  "I looked through the whole repository this morning and went over every one of the failing tests, and the problem turns out to be a stale cache in the build step. Fixed now.",
  "Here's the plan, step by step: first we pull the latest changes from main, then we run the whole test suite twice to be sure, and only after that do we tag the release and ship it.",
  "We checked **every single one of the twelve services we run in production today, including the old ones**, and all of them are healthy. Great.",
  "Ask Dr. Smith about No. 5 today. No. Tomorrow works too. Then call J. Doe at 3 p.m. if you can.",
  // Not cut at a pause while the marks of a long sentence may still change, past an abbreviation's stop too.
  "**See Dr. Smith, " + LONG + "now, and more.** Done.",
  "*`Dr`. Smith, " + LONG + "now, and more* done.",
  "*[Dr](u). Smith, " + LONG + "now, and more* done."
]

/** Replies that were rewritten rather than continued: each `take` in turn, then `rest`, of both streams. */
const rewrites = [
  ["Hello there. How are", "Hello there. Who is", "Hello there. Who is it? Fine. ", "Hello there. Who is it? Fine. Bye."],
  ["Sure. I'll look into **it", "Sure. I'll look into **it** now. ", "Sure. I'll look into it now. Done."],
  ["First sentence here. Second one", "Totally different text. ", "Totally different text. And more."],
  ["One. Two. Three. Four", "One two three. Four. Five. Six", "One two three. Four. Five. Six. Seven."],
  ["See **Dr. Smith** today. Then", "See **Dr. Smith** today. Then more. And", "See Dr. Smith today. Then more. And done."]
]
const chunked = (text: string, size: number) => {
  const pieces: string[] = []
  for (let end = size; end < text.length + size; end += size) pieces.push(text.slice(0, Math.min(end, text.length)))
  return pieces
}

const ids = [
  "",
  "a",
  "atlas",
  "muse",
  "rex",
  "nova",
  "sidekick-1",
  "8f14e45f-ceea-467f-a2a6-2c3b1d2e9f00",
  "Mona's helper",
  "Émile",
  "日本語",
  "😀grin",
  "a😀b🎉c",
  "\ud83d",
  "x".repeat(200),
  "The quick brown fox jumps over the lazy dog"
]

write("voice.json", {
  sentences: texts.map((input) => ({ input, output: sentences(input) })),
  finished: finishes.map((input) => ({ input, output: finished(input) })),
  speakable: markdown.map((input) => ({ input, output: speakable(input) })),
  speakableSoFar: [...markdown, ...streams.flatMap((text) => chunked(text, 11))].map((input) => ({ input, output: speakableSoFar(input) })),
  streams: streams.flatMap((text) =>
    [1, 7, 23].map((size) => {
      const stream = sentenceStream()
      const takes = chunked(text, size).map((partial) => ({ text: partial, taken: stream.take(partial) }))
      return { text, size, takes, rest: stream.rest() }
    })
  ),
  phrases: phraseTexts.flatMap((text) =>
    [1, 7, 23].map((size) => {
      const stream = phraseStream()
      const takes = chunked(text, size).map((partial) => ({ text: partial, taken: stream.take(partial) }))
      return { text, size, takes, rest: stream.rest() }
    })
  ),
  rewrites: rewrites.map((texts) => {
    const stream = phraseStream()
    const takes = texts.map((text) => ({ text, taken: stream.take(text) }))
    return { takes, rest: stream.rest() }
  }),
  sentenceRewrites: rewrites.map((texts) => {
    const stream = sentenceStream()
    const takes = texts.map((text) => ({ text, taken: stream.take(text) }))
    return { takes, rest: stream.rest() }
  }),
  voiceOf: [
    ...ids.map((id) => ({ id, voice: null, output: voiceOf({ id, voice: null }) })),
    { id: "atlas", voice: "M2", output: voiceOf({ id: "atlas", voice: "M2" }) },
    { id: "atlas", voice: "F2", output: voiceOf({ id: "atlas", voice: "F2" }) },
    { id: "atlas", voice: "X9", output: voiceOf({ id: "atlas", voice: "X9" as never }) },
    { id: "muse", voice: "", output: voiceOf({ id: "muse", voice: "" as never }) }
  ]
})

console.log("Voice goldens written to", OUT.pathname)
