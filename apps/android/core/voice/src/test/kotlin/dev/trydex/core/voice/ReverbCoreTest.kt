package dev.trydex.core.voice

import com.google.common.truth.Truth.assertThat
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.Voice
import dev.trydex.core.model.VoiceCodec
import dev.trydex.core.model.VoicePhraseStream
import dev.trydex.core.model.Voices
import org.junit.Test
import kotlin.math.abs
import kotlin.math.sin

class ReverbCoreTest {
    @Test fun voiceCodecRoundTrip() {
        val frames = VoiceCodec.MIN_FRAMES
        val codes = IntArray(VoiceCodec.CODEBOOKS * frames) { (it * 37) % VoiceCodec.CODES }
        val encoded = VoiceCodec.encodeCodesB64(codes)
        val decoded = VoiceCodec.decodeCodesB64(encoded)
        assertThat(decoded).isEqualTo(codes)
    }

    @Test fun legacyVoiceIdsNormalize() {
        assertThat(Voice.normalize("F2")).isEqualTo("en_female_narrator")
        assertThat(Voice.normalize("M2")).isEqualTo("en_male_narrator_1")
        assertThat(Voice.normalize("en_female_whisper")).isEqualTo("en_female_whisper")
        assertThat(Voice.normalize("custom-abc", setOf("custom-abc"))).isEqualTo("custom-abc")
        assertThat(Voice.normalize("custom-missing", setOf("custom-abc"))).isNull()
        assertThat(Voice.normalize("unknown")).isNull()
    }

    @Test fun hfTokenizerSupportsPairMergesAndAddedTokens() {
        // Reverb-style Qwen2 BPE tokenizer with pair-array merges and special tokens.
        val json = """
        {
          "normalizer": { "type": "NFC" },
          "pre_tokenizer": {
            "type": "Sequence",
            "pretokenizers": [
              { "type": "Split", "pattern": { "Regex": "(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+" } },
              { "type": "ByteLevel", "add_prefix_space": false, "use_regex": false }
            ]
          },
          "added_tokens": [
            { "id": 100, "content": "<|denoise|>", "special": true },
            { "id": 101, "content": "<|text_start|>", "special": true }
          ],
          "model": {
            "type": "BPE",
            "vocab": { "h": 0, "i": 1, "hi": 2, "Ġ": 3, "a": 4, "Ġa": 5 },
            "merges": [["h", "i"], ["Ġ", "a"]]
          }
        }
        """.trimIndent()
        val tok = HFTokenizer.fromJson(json)
        assertThat(tok.tokenToId("<|denoise|>")).isEqualTo(100)
        val ids = tok.encode("<|denoise|><|text_start|>hi a")
        assertThat(ids.toList()).containsExactly(100, 101, 2, 5).inOrder()
        assertThat(tok.decode(ids, skipSpecialTokens = true)).isEqualTo("hi a")
    }

    @Test fun hfTokenizerSupportsStringMergesForWhisper() {
        val json = """
        {
          "normalizer": null,
          "pre_tokenizer": { "type": "ByteLevel", "add_prefix_space": false, "use_regex": true },
          "added_tokens": [
            { "id": 50257, "content": "<|endoftext|>", "special": true },
            { "id": 50258, "content": "<|startoftranscript|>", "special": true }
          ],
          "model": {
            "type": "BPE",
            "vocab": { "o": 0, "k": 1, "ok": 2, "Ġ": 3, "g": 4, "Ġg": 5 },
            "merges": ["o k", "Ġ g"]
          }
        }
        """.trimIndent()
        val tok = HFTokenizer.fromJson(json)
        val ids = tok.encode("<|startoftranscript|>ok g<|endoftext|>")
        assertThat(ids.toList()).containsExactly(50258, 2, 5, 50257).inOrder()
        assertThat(tok.decode(ids, skipSpecialTokens = true)).isEqualTo("ok g")
    }

    @Test fun commitScheduleAndSamplerCompleteAllCoarseSlots() {
        val schedule = ReverbSampler.commitSchedule(ReverbSampler.DEFAULT_STEPS)
        assertThat(schedule.first()).isEqualTo(0.0)
        assertThat(schedule.last()).isWithin(1e-9).of(1.0)
        val frames = 12
        val tokens = LongArray(VoiceCodec.CODEBOOKS * frames) { VoiceCodec.MASK_CODE }
        val rng = ReverbSampler.Mulberry32(42u)
        val pass = ReverbSampler.StepPass(
            confidence = FloatArray(2 * frames) { 0.8f - (it * 0.01f) },
            prediction = LongArray(2 * frames) { (it % 512).toLong() },
            held = FloatArray(2 * frames) { 0.5f + (it * 0.01f) },
        )
        for (step in 0 until ReverbSampler.DEFAULT_STEPS) {
            ReverbSampler.samplePass(tokens, frames, pass, step, schedule, ReverbSampler.DEFAULT_REMASK_RATIO, rng)
        }
        // Every coarse slot (codebooks 0-1) must be committed after the final pass.
        for (i in 0 until 2 * frames) {
            assertThat(tokens[i]).isNotEqualTo(VoiceCodec.MASK_CODE)
        }
    }

    @Test fun promptDurationAndPostprocessing() {
        val prompt = ReverbSampler.buildPrompt(ReverbLanguage.En, "Hello world.", "How are you?")
        assertThat(prompt).isEqualTo(
            "<|denoise|><|lang_start|>en<|lang_end|><|instruct_start|>None<|instruct_end|><|text_start|>Hello world. How are you?<|text_end|>"
        )
        assertThat(ReverbSampler.roundHalfEven(2.5)).isEqualTo(2)
        assertThat(ReverbSampler.roundHalfEven(3.5)).isEqualTo(4)
        assertThat(ReverbSampler.pauseAfter("Wait...")).isWithin(1e-6).of(1.0)
        assertThat(ReverbSampler.pauseAfter("Ready?")).isWithin(1e-6).of(0.5)
        assertThat(ReverbSampler.pauseAfter("Done.\"")).isWithin(1e-6).of(0.375)

        // Generate 1.5s of audio with 0.3s leading silence, 0.8s tone, 0.4s trailing silence.
        val sr = Voices.SAMPLE_RATE
        val audio = FloatArray((1.5 * sr).toInt())
        for (i in (0.3 * sr).toInt() until (1.1 * sr).toInt()) {
            audio[i] = (0.5 * sin(2.0 * Math.PI * 440.0 * i / sr)).toFloat()
        }
        val speechFrames = ReverbSampler.speechFrames(audio, sr)
        assertThat(speechFrames).isAtLeast(15)
        assertThat(speechFrames).isAtMost(35)

        val trimmed = ReverbSampler.postprocess(audio, sr)
        assertThat(trimmed.size).isGreaterThan(0)
        assertThat(trimmed.size).isLessThan(audio.size)
        assertThat(trimmed.maxOf { abs(it) }).isAtMost(ReverbSampler.PEAK_LIMIT)
    }

    @Test fun partitionTextRespectsMaxDurationAndBoundaries() {
        val text = "First sentence here. Second sentence here. Third sentence here."
        val chunks = ReverbSampler.partitionText(
            text = text,
            maxDuration = 4.0,
            duration = { it.length * 0.12 },
        )
        assertThat(chunks).containsExactly("First sentence here.", "Second sentence here.", "Third sentence here.").inOrder()
    }

    @Test fun phraseStreamAndNormalizationCheck() {
        assertThat(Voices.needsNormalization("Hey Josh, that sounds awesome!")).isFalse()
        assertThat(Voices.needsNormalization("It costs $49 today.")).isTrue()
        assertThat(Voices.needsNormalization("Call Dr. Smith at 3 p.m.")).isTrue()
        assertThat(Voices.needsNormalization("Check the API status.")).isTrue()

        val stream = VoicePhraseStream()
        assertThat(stream.take("Hey Josh! ")).containsExactly("Hey Josh!")
        assertThat(stream.take("Hey Josh! Ask Dr. ")).isEmpty()
        assertThat(stream.take("Hey Josh! Ask Dr. Smith today. ")).containsExactly("Ask Dr. Smith today.")
        assertThat(stream.rest("Hey Josh! Ask Dr. Smith today. Thanks!")).containsExactly("Thanks!")

        // An ordinary sentence with commas is read whole: cutting it at a comma breaks its intonation.
        val clause = VoicePhraseStream()
        assertThat(clause.take("Hey Josh, I just checked on that, and")).isEmpty()
        assertThat(clause.rest("Hey Josh, I just checked on that, and everything is ready."))
            .containsExactly("Hey Josh, I just checked on that, and everything is ready.")

        // Only a long run-on sentence is split, at the first clause pause past FIRST_CLAUSE_MIN_*.
        val text = "I looked through the whole repository this morning and went over every one of the failing tests, and the problem turns out to be a stale cache in the build step."
        val runOn = VoicePhraseStream()
        assertThat(runOn.take(text.take(120)) + runOn.rest(text)).containsExactly(
            "I looked through the whole repository this morning and went over every one of the failing tests,",
            "and the problem turns out to be a stale cache in the build step.",
        ).inOrder()
    }

    @Test fun aPauseEndsYourTurnSoonerAfterAFinishedThought() {
        for (done in listOf("what's the weather like tomorrow", "can you help me", "turn the lights on", "Is it ready?", "okay")) {
            assertThat(Voices.trailsOff(done)).isFalse()
            assertThat(Voices.endOfTurnDelay(done)).isEqualTo(Voices.END_OF_TURN_MS)
        }
        for (going in listOf("I want to check the", "can you look at my", "it's for the launch and", "so um", "first,", "well...", "because", "what's the weather in", "and then \u2014")) {
            assertThat(Voices.trailsOff(going)).isTrue()
            assertThat(Voices.endOfTurnDelay(going)).isEqualTo(Voices.TRAILING_END_OF_TURN_MS)
        }
        assertThat(Voices.END_OF_TURN_MS).isAtLeast(1_000L)
        assertThat(Voices.TRAILING_END_OF_TURN_MS).isGreaterThan(Voices.END_OF_TURN_MS)
        for (short in listOf("Got it.", "Sure thing!", "Great question.")) assertThat(Voices.isShortPhrase(short)).isTrue()
        for (whole in listOf("Sure, I can help.", "Let me check on that for you.")) assertThat(Voices.isShortPhrase(whole)).isFalse()
    }

    @Test fun pausesAndEndCutFollowTheChunksLastMark() {
        assertThat(ReverbSampler.pauseAfter("All done.")).isEqualTo(0.375)
        assertThat(ReverbSampler.pauseAfter("Ready?")).isEqualTo(0.5)
        assertThat(ReverbSampler.pauseAfter("First,")).isEqualTo(0.13)
        assertThat(ReverbSampler.pauseAfter("Well\u2026")).isEqualTo(1.0)
        assertThat(ReverbSampler.pauseAfter("and then \u2014")).isEqualTo(0.2)
        for (sentence in listOf("All done.", "Really?", "Wow!", "He said \"stop.\"", "(It works.)")) assertThat(ReverbSampler.endsSentence(sentence)).isTrue()
        for (mid in listOf("high of seventy-two degrees,", "sunny with a", "first:")) assertThat(ReverbSampler.endsSentence(mid)).isFalse()
    }
}
