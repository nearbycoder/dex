package dev.trydex.core.voice

import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.VoiceCodec
import dev.trydex.core.model.Voices
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sqrt

/**
 * Pure-Kotlin Reverb-TTS masked-diffusion sampler, duration estimator, silence trimmer, and text partitioner
 * (mirrors `reverbTextToSpeech.ts`, `reverbUtils.ts`, and `reverbPartitioner.ts` in `react-native-executorch`,
 * and `ReverbSampler.swift` in `apps/ios`).
 */
object ReverbSampler {
    const val T_SHIFT = 0.1
    const val CODEBOOK_PENALTY = 5.0
    const val POSITION_TEMPERATURE = 5.0
    /**
     * Reverb's own number of masked-diffusion passes. Fewer passes synthesize faster but commit more of the audio per
     * pass, which smears consonants and garbles words; calls wait a moment longer for a voice that sounds right.
     */
    const val DEFAULT_STEPS = 8
    const val DEFAULT_REMASK_RATIO = 0.25
    const val MIN_FRAMES = 10
    const val DEFAULT_MAX_CHUNK_DURATION = 20.0
    /**
     * Longest chunk a call's phrase is read in, in seconds. Phrases are sentence-sized already (`VoicePhraseStream`),
     * so this only splits very long ones: a sentence read in one pass keeps its intonation.
     */
    const val FIRST_STREAM_CHUNK_DURATION = 12.0
    const val STREAM_CHUNK_DURATION = 16.0
    const val DEFAULT_END_CUT = 0.2
    const val DEFAULT_SILENCE_THRESHOLD = -50.0
    const val DEFAULT_KEEP = 0.1
    const val PEAK_LIMIT = 0.99f

    private const val SOUND_GAP_WINDOWS = 20 // 200 ms at 10 ms windows
    private const val BLIP_WINDOWS = 12      // 120 ms isolated edge burst

    /** Outputs from one main `step` pass over codebooks 0-1, `[2, frames]` row-major each. */
    class StepPass(
        val confidence: FloatArray,
        val prediction: LongArray,
        val held: FloatArray,
    )

    /** Deterministic mulberry32 PRNG matching JavaScript's `mulberry32(seed)`. */
    class Mulberry32(seed: UInt) {
        private var state: UInt = seed

        fun next(): Double {
            state += 0x6D2B79F5u
            var t = state
            t = (t xor (t shr 15)) * (t or 1u)
            t = t xor (t + ((t xor (t shr 7)) * (t or 61u)))
            return (t xor (t shr 14)).toDouble() / 4_294_967_296.0
        }
    }

    /** Python-style round half to even (`roundHalfEven`). */
    fun roundHalfEven(value: Double): Int = Math.rint(value).toInt()

    /** Prompt string expected by Reverb-TTS backbone. */
    fun buildPrompt(language: ReverbLanguage, referenceTranscript: String, text: String): String =
        "<|denoise|><|lang_start|>${language.id}<|lang_end|><|instruct_start|>None<|instruct_end|><|text_start|>$referenceTranscript $text<|text_end|>"

    /** Cumulative share of coarse slots committed after each main pass, from 0 to 1. */
    fun commitSchedule(steps: Int): DoubleArray = DoubleArray(steps + 1) { i ->
        val t = i.toDouble() / steps.toDouble()
        (T_SHIFT * t) / (1.0 - (1.0 - T_SHIFT) * t)
    }

    /**
     * Runs one main pass over codebooks 0-1 of [tokens] (`[8 * frames]`) in place:
     * commits the pass's share of masked slots by Gumbel-perturbed confidence, then re-masks
     * the least confident previously held tokens (except on the final step).
     */
    fun samplePass(
        tokens: LongArray,
        frames: Int,
        pass: StepPass,
        step: Int,
        schedule: DoubleArray,
        remaskRatio: Double = DEFAULT_REMASK_RATIO,
        rng: Mulberry32,
    ) {
        val slots = 2 * frames
        val isLast = step == schedule.size - 2
        val score = DoubleArray(slots)
        val masked = ArrayList<Int>(slots)
        val held = ArrayList<Int>(slots)

        for (i in 0 until slots) {
            val u = rng.next()
            val gumbel = -ln(-ln(u + 1e-10) + 1e-10)
            if (tokens[i] != VoiceCodec.MASK_CODE) {
                held.add(i)
                continue
            }
            val penalty = CODEBOOK_PENALTY * (i / frames).toDouble()
            score[i] = (pass.confidence[i].toDouble() - penalty) / POSITION_TEMPERATURE + gumbel
            masked.add(i)
        }

        val share = ceil(slots.toDouble() * (schedule[step + 1] - schedule[step])).toInt()
        val count = if (isLast) masked.size else min(masked.size, share)
        masked.sortWith { a, b -> score[b].compareTo(score[a]) }
        for (k in 0 until count) {
            val idx = masked[k]
            tokens[idx] = pass.prediction[idx]
        }

        if (isLast || remaskRatio <= 0.0) return
        held.sortWith { a, b -> pass.held[a].compareTo(pass.held[b]) }
        val remaskCount = min(held.size, roundHalfEven(remaskRatio * count.toDouble()))
        for (k in 0 until remaskCount) {
            tokens[held[k]] = VoiceCodec.MASK_CODE
        }
    }

    /** Spoken weight by Unicode general category: separators 0.2, marks 0, punctuation/symbols 0.5, numbers 3.5, rest 1. */
    fun spokenWeight(text: String): Double {
        var weight = 0.0
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            i += Character.charCount(cp)
            weight += when (Character.getType(cp).toByte()) {
                Character.SPACE_SEPARATOR, Character.LINE_SEPARATOR, Character.PARAGRAPH_SEPARATOR -> 0.2
                Character.NON_SPACING_MARK, Character.COMBINING_SPACING_MARK, Character.ENCLOSING_MARK -> 0.0
                Character.CONNECTOR_PUNCTUATION, Character.DASH_PUNCTUATION, Character.START_PUNCTUATION,
                Character.END_PUNCTUATION, Character.INITIAL_QUOTE_PUNCTUATION, Character.FINAL_QUOTE_PUNCTUATION,
                Character.OTHER_PUNCTUATION, Character.MATH_SYMBOL, Character.CURRENCY_SYMBOL,
                Character.MODIFIER_SYMBOL, Character.OTHER_SYMBOL -> 0.5
                Character.DECIMAL_DIGIT_NUMBER, Character.LETTER_NUMBER, Character.OTHER_NUMBER -> 3.5
                else -> 1.0
            }
        }
        return weight
    }

    /** Estimates codec frames (25 fps) needed to speak [text] at a reference clip's pace. */
    fun estimateTargetFrames(text: String, referenceText: String, referenceFrames: Int): Int {
        var frames = (spokenWeight(text) / max(spokenWeight(referenceText), 1.0)) * referenceFrames.toDouble()
        if (frames < 50.0) {
            frames = 50.0 * (max(frames, 0.0) / 50.0).pow(1.0 / 3.0)
        }
        return max(1, floor(frames).toInt())
    }

    /** Active speaking duration in seconds of a reference clip (without silent edges, internal pauses capped at [maxPause]). */
    fun speechLength(
        audio: FloatArray,
        sampleRate: Int = Voices.SAMPLE_RATE,
        maxPause: Double = 0.5,
        lead: Double = 0.1,
        trail: Double = 0.2,
    ): Double {
        val window = sampleRate / 100
        if (window <= 0) return audio.size.toDouble() / max(sampleRate, 1).toDouble()
        val count = audio.size / window
        if (count <= 0) return audio.size.toDouble() / sampleRate.toDouble()

        var totalEnergy = 0.0
        val sampleCount = count * window
        for (i in 0 until sampleCount) {
            val s = audio[i].toDouble()
            totalEnergy += s * s
        }
        val rms = sqrt(totalEnergy / sampleCount.toDouble())
        val gain = 0.1 / max(rms, 1e-8)

        val minRms = max(0.0, 10.0.pow(DEFAULT_SILENCE_THRESHOLD / 20.0) - 1e-10)
        val minRawEnergy = (minRms * minRms * window.toDouble()) / (gain * gain)

        val loud = ArrayList<Int>(count)
        for (w in 0 until count) {
            var sq = 0.0
            val base = w * window
            for (i in base until base + window) {
                val s = audio[i].toDouble()
                sq += s * s
            }
            if (sq >= minRawEnergy) {
                loud.add(w)
            }
        }
        if (loud.isEmpty()) return audio.size.toDouble() / sampleRate.toDouble()

        val cap = roundHalfEven(maxPause * 100.0)
        var kept = loud.size
        for (k in 1 until loud.size) {
            kept += min(loud[k] - loud[k - 1] - 1, cap)
        }
        val first = loud.first()
        val last = loud.last()
        val edges = min(first, roundHalfEven(lead * 100.0)) + min(count - 1 - last, roundHalfEven(trail * 100.0))
        return (kept + edges).toDouble() / 100.0
    }

    /** Speaking time as codec frames (25 fps), rounded half to even. */
    fun speechFrames(audio: FloatArray, sampleRate: Int = Voices.SAMPLE_RATE): Int =
        max(1, roundHalfEven(speechLength(audio, sampleRate = sampleRate) * VoiceCodec.FRAME_RATE.toDouble()))

    /** Cuts [endCut] seconds from the end, then trims leading/trailing silence and isolated edge codec bursts. */
    fun postprocess(
        audio: FloatArray,
        sampleRate: Int = Voices.SAMPLE_RATE,
        endCut: Double = DEFAULT_END_CUT,
        silenceThreshold: Double = DEFAULT_SILENCE_THRESHOLD,
        keep: Double = DEFAULT_KEEP,
    ): FloatArray {
        val cutSamples = floor(endCut * sampleRate.toDouble()).toInt()
        val clipEnd = max(0, audio.size - cutSamples)
        if (clipEnd <= 0) return FloatArray(0)
        val trimmed = trimSilenceSlice(audio, clipEnd, sampleRate = sampleRate, threshold = silenceThreshold, keep = keep, copyIfUnchanged = true)
        limitPeak(trimmed)
        applySoftEdges(trimmed, sampleRate = sampleRate)
        return trimmed
    }

    /** Applies a 6 ms cosine fade-in/fade-out so streamed chunks stitch cleanly with zero clicks. */
    fun applySoftEdges(samples: FloatArray, sampleRate: Int = Voices.SAMPLE_RATE) {
        val fade = min((0.006 * sampleRate.toDouble()).toInt(), samples.size / 4)
        if (fade <= 0) return
        val denom = (fade + 1).toDouble()
        for (i in 0 until fade) {
            val gain = (0.5 * (1.0 - kotlin.math.cos(Math.PI * (i + 1).toDouble() / denom))).toFloat()
            samples[i] *= gain
            samples[samples.size - 1 - i] *= gain
        }
    }

    /** Trims leading and trailing silence in 10 ms windows, dropping isolated edge bursts <= 120 ms. */
    fun trimSilence(
        audio: FloatArray,
        sampleRate: Int = Voices.SAMPLE_RATE,
        threshold: Double = DEFAULT_SILENCE_THRESHOLD,
        keep: Double = DEFAULT_KEEP,
    ): FloatArray = trimSilenceSlice(audio, audio.size, sampleRate, threshold, keep, copyIfUnchanged = false)

    private fun trimSilenceSlice(
        audio: FloatArray,
        limit: Int,
        sampleRate: Int,
        threshold: Double,
        keep: Double,
        copyIfUnchanged: Boolean,
    ): FloatArray {
        val window = sampleRate / 100
        if (window <= 0) return if (copyIfUnchanged || limit != audio.size) audio.copyOfRange(0, limit) else audio
        val windows = limit / window
        if (windows <= 0) return if (copyIfUnchanged || limit != audio.size) audio.copyOfRange(0, limit) else audio

        val minRms = max(0.0, 10.0.pow(threshold / 20.0) - 1e-10)
        val minEnergy = minRms * minRms * window.toDouble()

        class SoundRun(val first: Int, var last: Int, var loud: Int)
        val sounds = ArrayList<SoundRun>()
        for (w in 0 until windows) {
            var energy = 0.0
            val base = w * window
            for (i in base until base + window) {
                val s = audio[i].toDouble()
                energy += s * s
            }
            if (energy < minEnergy) continue
            val last = sounds.lastOrNull()
            if (last != null && w - last.last <= SOUND_GAP_WINDOWS) {
                last.last = w
                last.loud++
            } else {
                sounds.add(SoundRun(w, w, 1))
            }
        }
        if (sounds.isEmpty()) return if (copyIfUnchanged || limit != audio.size) audio.copyOfRange(0, limit) else audio

        if (sounds.size > 1 && sounds.first().loud <= BLIP_WINDOWS) sounds.removeAt(0)
        if (sounds.size > 1 && sounds.last().loud <= BLIP_WINDOWS) sounds.removeAt(sounds.size - 1)

        val margin = roundHalfEven(keep * 100.0)
        val start = max(sounds.first().first - margin, 0) * window
        val end = min((sounds.last().last + 1 + margin) * window, limit)
        if (start >= end) return if (copyIfUnchanged || limit != audio.size) audio.copyOfRange(0, limit) else audio
        return audio.copyOfRange(start, end)
    }

    /** Scales down audio exceeding [PEAK_LIMIT] (0.99) so it never clips. */
    fun limitPeak(samples: FloatArray) {
        var loudest = 0f
        for (s in samples) {
            val a = abs(s)
            if (a > loudest) loudest = a
        }
        if (loudest <= PEAK_LIMIT) return
        val scale = PEAK_LIMIT / loudest
        for (i in samples.indices) samples[i] *= scale
    }

    private const val PAUSE_CLOSERS = " \t\n\r\"'”’»)]}"

    /** Pause in seconds after a chunk based on final punctuation (matching `pauseAfter`). */
    fun pauseAfter(chunk: String): Double {
        var endIdx = chunk.length
        while (endIdx > 0 && chunk[endIdx - 1] in PAUSE_CLOSERS) endIdx--
        val end = chunk.substring(0, endIdx)
        val ms = if (end.endsWith("...") || end.endsWith('\u2026')) {
            1000.0
        } else {
            when (end.lastOrNull()) {
                '.' -> 375.0
                '?' -> 500.0
                '!' -> 250.0
                ';' -> 400.0
                ',' -> 130.0
                ':' -> 250.0
                '-', '\u2014', '\u2013' -> 200.0
                else -> 0.0
            }
        }
        return ms / 1000.0
    }

    /**
     * Whether a chunk ends a sentence (`.` `!` `?` `…`, before any closing quotes or brackets). Only then does Reverb's
     * audio end in silence that [postprocess]'s end cut can take; a chunk ending mid-sentence is still speaking there.
     */
    fun endsSentence(chunk: String): Boolean {
        var endIdx = chunk.length
        while (endIdx > 0 && (chunk[endIdx - 1] in PAUSE_CLOSERS || chunk[endIdx - 1].isWhitespace())) endIdx--
        return endIdx > 0 && chunk[endIdx - 1] in ".!?\u2026"
    }

    private const val EOS_CHARS = ".?!;…|।॥¿¡。．！？；"
    private const val PAUSE_CHARS = ",:\u2014\u00AB\u00BB、，：〜～"
    private const val WORD_CLOSERS = "\"'”’»)]}"
    private val WHITESPACE = Regex("\\s+")

    /**
     * Splits long text into chunks fitting [maxDuration] seconds (and optional [fits] predicate),
     * preferring sentence boundaries, then pause punctuation, then words.
     */
    fun partitionText(
        text: String,
        maxDuration: Double = DEFAULT_MAX_CHUNK_DURATION,
        duration: (String) -> Double,
        fits: (String) -> Boolean = { true },
    ): List<String> {
        fun splitAfter(words: List<String>, boundary: String): List<List<String>> {
            val runs = ArrayList<MutableList<String>>()
            runs.add(ArrayList())
            for (word in words) {
                runs.last().add(word)
                var end = word.length
                while (end > 0 && word[end - 1] in WORD_CLOSERS) end--
                if (end > 0 && word[end - 1] in boundary) {
                    runs.add(ArrayList())
                }
            }
            return runs.filter { it.isNotEmpty() }
        }

        fun canFit(words: List<String>): Boolean {
            val chunk = words.joinToString(" ")
            return duration(chunk) <= maxDuration && fits(chunk)
        }

        val words = text.trim().split(WHITESPACE).filter { it.isNotEmpty() }
        if (words.isEmpty()) return emptyList()

        val boundaries = listOf(EOS_CHARS, PAUSE_CHARS)
        val queue = ArrayDeque<Pair<List<String>, Int>>()
        splitAfter(words, EOS_CHARS).forEach { queue.addLast(it to 0) }
        val chunks = ArrayList<String>()
        var current = ArrayList<String>()

        while (queue.isNotEmpty()) {
            val (unitWords, level) = queue.removeFirst()
            val candidate = if (current.isEmpty()) unitWords else current + unitWords
            if (canFit(candidate)) {
                current.addAll(unitWords)
            } else if (current.isNotEmpty()) {
                chunks.add(current.joinToString(" "))
                current = ArrayList()
                queue.addFirst(unitWords to level)
            } else if (unitWords.size == 1) {
                chunks.add(unitWords[0])
            } else {
                var nextLevel = level + 1
                var pieces = if (nextLevel < boundaries.size) splitAfter(unitWords, boundaries[nextLevel]) else emptyList()
                if (pieces.size < 2) {
                    nextLevel = boundaries.size
                    pieces = unitWords.map { listOf(it) }
                }
                for (k in pieces.indices.reversed()) {
                    queue.addFirst(pieces[k] to nextLevel)
                }
            }
        }
        if (current.isNotEmpty()) chunks.add(current.joinToString(" "))
        return chunks
    }
}
