import assert from "node:assert/strict"
import { test } from "node:test"
import {
  decodeVoiceCodesB64,
  END_OF_TURN_MS,
  encodeVoiceCodesB64,
  endOfTurnDelay,
  endsSentence,
  finished,
  isShortPhrase,
  normalizeVoiceId,
  pauseAfter,
  phraseStream,
  sentences,
  sentenceStream,
  speakable,
  splitVoiceChunks,
  TRAILING_END_OF_TURN_MS,
  trailsOff,
  voiceOf
} from "../src/shared/voice.ts"

const reply = `Sure! Here's the **plan**:\n\n1. Wake up at 7 a.m. and stretch.\n2. Read [the docs](https://x.y) for Dr. Smith.\n\n\`\`\`js\nconsole.log(1)\n\`\`\`\n| a | b |\n|---|---|\nThat's it. See https://example.com for more`

test("speakable keeps what can be heard", () => {
  assert.equal(speakable(reply).replace(/\s+/g, " "), "Sure! Here's the plan: Wake up at 7 a.m. and stretch. Read the docs for Dr. Smith. That's it. See a link for more")
})

test("sentences don't break after titles, initials, or times", () => {
  assert.deepEqual(sentences("Ask Dr. Smith. It's at 7 a.m. Today! J. R. R. Tolkien wrote it. 3.5 percent."), [
    "Ask Dr. Smith.",
    "It's at 7 a.m. Today!",
    "J. R. R. Tolkien wrote it.",
    "3.5 percent."
  ])
})

test("a sentence ends after “No.” or a small letter, and the next starts with a capital in any script", () => {
  assert.deepEqual(sentences("Is it raining? No. It is sunny."), ["Is it raining?", "No.", "It is sunny."])
  assert.deepEqual(sentences("No. 5 is next."), ["No. 5 is next."])
  assert.deepEqual(sentences("Pick option b. Then go."), ["Pick option b.", "Then go."])
  assert.deepEqual(sentences("Il est là. Élise arrive. Ça va."), ["Il est là.", "Élise arrive.", "Ça va."])
  assert.deepEqual(sentences("¿Qué tal? ¡Muy bien! Gracias."), ["¿Qué tal?", "¡Muy bien!", "Gracias."])
  assert.deepEqual(sentences("He said “hi.” Then left."), ["He said “hi.”", "Then left."])
})

test("finished adds a full stop only where the text has no mark", () => {
  assert.equal(finished("Hi there"), "Hi there.")
  assert.equal(finished("Wait,"), "Wait,")
  assert.equal(finished("see you :)"), "see you :).")
  assert.equal(finished("Really?”"), "Really?”")
})

test("a streamed reply is cut into the same sentences as the whole one, each once", () => {
  for (const step of [1, 3, 7, 40]) {
    const stream = sentenceStream()
    const said: string[] = []
    for (let end = step; end < reply.length; end += step) said.push(...stream.take(reply.slice(0, end)))
    said.push(...stream.rest(reply))
    assert.deepEqual(said, sentences(speakable(reply)), `in steps of ${step}`)
  }
})

test("voiceOf maps legacy tiny-voca ids, keeps Reverb presets and custom voices, and hashes deterministically", () => {
  assert.equal(voiceOf({ id: "anything", voice: "F2" }), "en_female_narrator")
  assert.equal(voiceOf({ id: "anything", voice: "M2" }), "en_male_narrator_1")
  assert.equal(voiceOf({ id: "anything", voice: "en_male_narrator_2" }), "en_male_narrator_2")
  assert.equal(voiceOf({ id: "anything", voice: "custom-josh-123456" }), "custom-josh-123456")
  assert.equal(normalizeVoiceId("custom-missing-000000", new Set(["custom-josh-123456"])), null)
  assert.equal(voiceOf({ id: "muse-abc123" }), voiceOf({ id: "muse-abc123", voice: null }))
  const picked = new Set(Array.from({ length: 20 }, (_, index) => voiceOf({ id: `sidekick-${index}` })))
  assert.deepEqual([...picked].sort(), ["en_female_narrator", "en_male_narrator_1"])
})

test("encodeVoiceCodesB64 / decodeVoiceCodesB64 round-trips codec codes cleanly", () => {
  const original = Int32Array.from({ length: 8 * 100 }, (_, i) => (i * 37) % 1024)
  const encoded = encodeVoiceCodesB64(original)
  const decoded = decodeVoiceCodesB64(encoded)
  assert.deepEqual([...decoded], [...original])
})

test("phraseStream reads whole sentences as they complete, without breaking abbreviations", () => {
  const stream = phraseStream()
  // Sentence 1 flushes as soon as whitespace follows punctuation — before sentence 2's first letter arrives.
  assert.deepEqual(stream.take("Hey Josh! "), ["Hey Josh!"])
  // Doesn't split abbreviations like Dr. Smith.
  assert.deepEqual(stream.take("Hey Josh! Ask Dr. "), [])
  assert.deepEqual(stream.take("Hey Josh! Ask Dr. Smith today. "), ["Ask Dr. Smith today."])
  assert.deepEqual(stream.rest("Hey Josh! Ask Dr. Smith today. Thanks!"), ["Thanks!"])

  // An ordinary sentence with commas is read whole: cutting it at a comma breaks its intonation.
  const clause = phraseStream()
  assert.deepEqual(clause.take("Hey Josh, I just checked on that, and"), [])
  assert.deepEqual(clause.rest("Hey Josh, I just checked on that, and everything is ready."), [
    "Hey Josh, I just checked on that, and everything is ready."
  ])

  // Only a long run-on sentence is split, at the first clause pause past FIRST_CLAUSE_MIN_*.
  const runOn = phraseStream()
  const text =
    "I looked through the whole repository this morning and went over every one of the failing tests, and the problem turns out to be a stale cache in the build step."
  const said = [...runOn.take(text.slice(0, 120)), ...runOn.rest(text)]
  assert.deepEqual(said, [
    "I looked through the whole repository this morning and went over every one of the failing tests,",
    "and the problem turns out to be a stale cache in the build step."
  ])
})

test("splitVoiceChunks keeps sentence-sized text whole and splits only long utterances", () => {
  assert.deepEqual(splitVoiceChunks("Short sentence."), ["Short sentence."])
  const sentence =
    "I just checked your workspace, looked over the latest changes, and everything looks completely ready to ship whenever you want to deploy."
  assert.deepEqual(splitVoiceChunks(sentence), [sentence])
  const chunks = splitVoiceChunks(sentence, 70, 90)
  assert.ok(chunks.length >= 2)
  assert.equal(chunks.join(" "), sentence)
})

test("pauseAfter gives Reverb's beat after a sentence and a breath after a comma", () => {
  assert.equal(pauseAfter("All done."), 0.375)
  assert.equal(pauseAfter("Ready?"), 0.5)
  assert.equal(pauseAfter("Great!"), 0.25)
  assert.equal(pauseAfter("First,"), 0.13)
  assert.equal(pauseAfter("Well…"), 1)
  assert.equal(pauseAfter("He said “stop.”"), 0.375)
  assert.equal(pauseAfter("no mark"), 0)
})

test("only a chunk that ends a sentence ends in the silence Reverb's end cut takes", () => {
  for (const sentence of ["All done.", "Really?", "Wow!", "Well…", 'He said "stop."', "(It works.)"]) assert.equal(endsSentence(sentence), true, sentence)
  for (const mid of ["high of seventy-two degrees,", "sunny with a", "first:", "and then —"]) assert.equal(endsSentence(mid), false, mid)
})

test("a pause ends your turn sooner after a finished thought than one that trails off", () => {
  for (const done of ["what's the weather like tomorrow", "can you help me", "turn the lights on", "Is it ready?", "okay"]) {
    assert.equal(trailsOff(done), false, done)
    assert.equal(endOfTurnDelay(done), END_OF_TURN_MS, done)
  }
  for (const going of ["I want to check the", "can you look at my", "it's for the launch and", "so um", "first,", "well...", "because", "what's the weather in"]) {
    assert.equal(trailsOff(going), true, going)
    assert.equal(endOfTurnDelay(going), TRAILING_END_OF_TURN_MS, going)
  }
  assert.ok(END_OF_TURN_MS >= 1000 && TRAILING_END_OF_TURN_MS > END_OF_TURN_MS)
})

test("short phrases are the ones held to be read with the next", () => {
  for (const short of ["Got it.", "Sure thing!", "Great question.", "Okay."]) assert.equal(isShortPhrase(short), true, short)
  for (const whole of ["Sure, I can help.", "Let me check on that for you."]) assert.equal(isShortPhrase(whole), false, whole)
})
