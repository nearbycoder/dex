package dev.trydex.android.voice

import dev.trydex.core.client.DexSession
import dev.trydex.core.client.DexVoice
import dev.trydex.core.client.VoiceException
import dev.trydex.core.model.ClonedVoiceResult
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.ReverbVoiceReference
import dev.trydex.core.model.Voice
import dev.trydex.core.model.VoiceCodec
import dev.trydex.core.model.VoiceModelKey
import dev.trydex.core.model.Voices
import dev.trydex.core.voice.HFTokenizer
import dev.trydex.core.voice.ReverbSampler
import dev.trydex.core.voice.Speech
import dev.trydex.core.voice.VoiceCloner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import org.pytorch.executorch.EValue
import org.pytorch.executorch.Module
import org.pytorch.executorch.Tensor
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.coroutineContext
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.random.Random

/**
 * On-device Reverb-TTS synthesizer and Higgs Audio v2 voice cloner on Android using ExecuTorch 1.5.1
 * (Vulkan GPU int4 backbone with automatic CPU XNNPACK 8da8w fallback + XNNPACK fp16 codec decoder +
 * lazy XNNPACK int8 codec encoder downloaded only when the user clones a voice).
 */
class ReverbExecuTorchEngine(
    private val http: OkHttpClient,
    private val sessionProvider: () -> DexSession?,
    private val dir: File,
) : Speech, VoiceCloner {
    private val loadMutex = Mutex()
    private val runMutex = Mutex()
    private val encoderMutex = Mutex()

    @Volatile private var runner: Runner? = null
    @Volatile private var encoderModule: Module? = null
    private val customVoiceCache = ConcurrentHashMap<String, ReverbVoiceReference>()
    private val refCodesCache = ConcurrentHashMap<String, LongArray>()

    private class Runner(
        val backbone: Module,
        val decoder: Module,
        val tokenizer: HFTokenizer,
    )

    private fun requireSession(): DexSession =
        sessionProvider() ?: throw VoiceException("Sign in again to use voice.", 401)

    override suspend fun warmVoice(voice: Voice, updatedAt: Long?) {
        val session = sessionProvider() ?: return
        resolveReference(session, voice, updatedAt)
    }

    override suspend fun warmIfCached(voice: Voice, updatedAt: Long?) {
        if (!PRIMARY_TTS_BUNDLE.all { DexVoice.hasCached(dir, it) }) return
        runCatching {
            load()
            warmVoice(voice, updatedAt)
        }
    }

    override suspend fun load(onProgress: (Float) -> Unit) {
        if (runner != null) return
        loadMutex.withLock {
            if (runner != null) return
            val session = requireSession()
            val files = DexVoice.ensureBundle(http, session, dir, PRIMARY_TTS_BUNDLE, onProgress)
            val vulkanBackboneFile = files[VoiceModelKey.REVERB_VULKAN_INT4]
                ?: throw VoiceException("Reverb backbone model file is missing.")
            val decoderFile = files[VoiceModelKey.REVERB_CODEC_DECODER_XNNPACK]
                ?: throw VoiceException("Reverb codec decoder file is missing.")
            val tokenizerFile = files[VoiceModelKey.REVERB_TOKENIZER]
                ?: throw VoiceException("Reverb tokenizer file is missing.")

            runner = withContext(Dispatchers.Default) {
                val backbone = try {
                    loadBackbone(vulkanBackboneFile)
                } catch (_: Throwable) {
                    // Automatic CPU fallback when Vulkan compute is unsupported on a device/emulator.
                    val cpuFile = DexVoice.model(http, session, dir, VoiceModelKey.REVERB_XNNPACK_8DA8W) { frac ->
                        onProgress((0.5f + frac * 0.5f).coerceIn(0f, 1f))
                    }
                    loadBackbone(cpuFile)
                }
                val decoder = Module.load(decoderFile.absolutePath, Module.LOAD_MODE_MMAP).apply {
                    loadMethod("forward")
                }
                val tokenizer = HFTokenizer.fromFile(tokenizerFile)
                Runner(backbone = backbone, decoder = decoder, tokenizer = tokenizer)
            }
        }
    }

    private fun loadBackbone(file: File): Module {
        val mod = Module.load(file.absolutePath, Module.LOAD_MODE_MMAP)
        try {
            mod.loadMethod("prefill")
            mod.loadMethod("step")
            mod.loadMethod("polish")
            return mod
        } catch (t: Throwable) {
            runCatching { mod.destroy() }
            throw t
        }
    }

    private suspend fun resolveReference(session: DexSession, voice: Voice, updatedAt: Long?): ReverbVoiceReference {
        if (voice.isCustom) {
            val cacheKey = if (updatedAt != null && updatedAt > 0L) "${voice.id}@$updatedAt" else voice.id
            customVoiceCache[cacheKey]?.let { return it }
            return try {
                DexVoice.customVoice(http, session, voice.id, updatedAt).also { customVoiceCache[cacheKey] = it }
            } catch (e: VoiceException) {
                if (e.status == 404) DexVoice.presetVoice(http, session, dir, Voice.EN_FEMALE_NARRATOR.id) else throw e
            }
        }
        val presetId = if (voice.isPreset) voice.id else Voice.EN_FEMALE_NARRATOR.id
        return DexVoice.presetVoice(http, session, dir, presetId)
    }

    override suspend fun synthesize(
        text: String,
        voice: Voice,
        language: ReverbLanguage?,
        updatedAt: Long?,
    ): FloatArray {
        val pieces = ArrayList<FloatArray>()
        var totalSamples = 0
        synthesizeStream(text, voice, language, updatedAt) { chunk ->
            pieces.add(chunk)
            totalSamples += chunk.size
        }
        if (pieces.isEmpty()) return FloatArray(0)
        if (pieces.size == 1) return pieces[0]
        val combined = FloatArray(totalSamples)
        var offset = 0
        for (piece in pieces) {
            System.arraycopy(piece, 0, combined, offset, piece.size)
            offset += piece.size
        }
        return combined
    }

    override suspend fun synthesizeStream(
        text: String,
        voice: Voice,
        language: ReverbLanguage?,
        updatedAt: Long?,
        onChunk: suspend (FloatArray) -> Unit,
    ) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        load()
        val active = runner ?: throw VoiceException("Voice engine is not ready.")
        val session = requireSession()
        val reference = resolveReference(session, voice, updatedAt)
        val effectiveLanguage = language ?: reference.language
        val prepared = if (Voices.needsNormalization(trimmed)) {
            DexVoice.prepareText(http, session, trimmed, effectiveLanguage)
        } else {
            trimmed
        }
        if (prepared.isBlank()) return

        withContext(Dispatchers.Default) {
            runMutex.withLock {
                synthesizeStreamLocked(
                    active = active,
                    preparedText = prepared,
                    voice = reference,
                    language = effectiveLanguage,
                    onChunk = onChunk,
                )
            }
        }
    }

    private suspend fun synthesizeStreamLocked(
        active: Runner,
        preparedText: String,
        voice: ReverbVoiceReference,
        language: ReverbLanguage,
        steps: Int = ReverbSampler.DEFAULT_STEPS,
        remaskRatio: Double = ReverbSampler.DEFAULT_REMASK_RATIO,
        firstChunkDuration: Double = ReverbSampler.FIRST_STREAM_CHUNK_DURATION,
        maxChunkDuration: Double = ReverbSampler.STREAM_CHUNK_DURATION,
        onChunk: suspend (FloatArray) -> Unit,
    ) {
        val refFrames = voice.frames
        if (refFrames < VoiceCodec.MIN_FRAMES || voice.codes.size != VoiceCodec.CODEBOOKS * refFrames) {
            throw VoiceException("Invalid voice reference data.")
        }
        val paceFrames = voice.speechFrames.coerceIn(1, refFrames)
        val refKey = "${voice.id}#$refFrames#${voice.codes.firstOrNull() ?: 0}#${voice.codes.lastOrNull() ?: 0}"
        val refCodes64 = refCodesCache.getOrPut(refKey) {
            LongArray(voice.codes.size) { voice.codes[it].toLong() }
        }

        fun encodePrompt(chunk: String): IntArray =
            active.tokenizer.encode(ReverbSampler.buildPrompt(language, voice.transcript, chunk))

        fun chunkDuration(chunk: String): Double =
            ReverbSampler.estimateTargetFrames(chunk, voice.transcript, paceFrames).toDouble() / VoiceCodec.FRAME_RATE.toDouble()

        val initialCap = min(firstChunkDuration, maxChunkDuration)
        val chunks = ReverbSampler.partitionText(
            text = preparedText,
            maxDuration = maxChunkDuration,
            duration = ::chunkDuration,
            fits = { chunk -> encodePrompt(chunk).size <= MAX_PROMPT_TOKENS },
        ).toMutableList()
        if (chunks.isNotEmpty() && chunkDuration(chunks[0]) > initialCap) {
            val splitFirst = ReverbSampler.partitionText(
                text = chunks[0],
                maxDuration = initialCap,
                duration = ::chunkDuration,
                fits = { chunk -> encodePrompt(chunk).size <= MAX_PROMPT_TOKENS },
            )
            if (splitFirst.size > 1) {
                chunks.removeAt(0)
                chunks.addAll(0, splitFirst)
            }
        }

        val baseSeed = Random.nextInt().toUInt()

        for ((chunkIndex, chunk) in chunks.withIndex()) {
            coroutineContext.ensureActive()
            val ids32 = encodePrompt(chunk)
            if (ids32.isEmpty()) continue
            val estimated = ReverbSampler.estimateTargetFrames(chunk, voice.transcript, paceFrames)
            val frames = estimated.coerceIn(ReverbSampler.MIN_FRAMES, VoiceCodec.MAX_FRAMES)
            val ids64 = LongArray(ids32.size) { ids32[it].toLong() }
            var audio = synthesizeChunk(
                active = active,
                ids = ids64,
                refCodes = refCodes64,
                refFrames = refFrames,
                frames = frames,
                steps = steps,
                remaskRatio = remaskRatio,
                seed = baseSeed + chunkIndex.toUInt(),
                endsSentence = ReverbSampler.endsSentence(chunk),
            )
            val pause = ReverbSampler.pauseAfter(chunk)
            if (chunkIndex < chunks.lastIndex && pause > 0.0) {
                val silenceSamples = (pause * Voices.SAMPLE_RATE).roundToInt()
                if (silenceSamples > 0) {
                    val padded = FloatArray(audio.size + silenceSamples)
                    System.arraycopy(audio, 0, padded, 0, audio.size)
                    audio = padded
                }
            }
            if (audio.isNotEmpty()) {
                onChunk(audio)
            }
        }
    }

    private suspend fun synthesizeChunk(
        active: Runner,
        ids: LongArray,
        refCodes: LongArray,
        refFrames: Int,
        frames: Int,
        steps: Int,
        remaskRatio: Double,
        seed: UInt,
        endsSentence: Boolean,
    ): FloatArray {
        // 1. Prefill prompt + reference audio codes -> Float16 KV cache (kept opaque as EValue)
        val idsTensor = Tensor.fromBlob(ids, longArrayOf(ids.size.toLong()))
        val refTensor = Tensor.fromBlob(refCodes, longArrayOf(VoiceCodec.CODEBOOKS.toLong(), refFrames.toLong()))
        val prefillOut = active.backbone.execute("prefill", EValue.from(idsTensor), EValue.from(refTensor))
        val cacheValue = prefillOut.firstOrNull() ?: throw VoiceException("Reverb prefill returned no KV cache.")

        // 2. Main masked-diffusion passes over coarse codebooks 0-1
        val tokens = LongArray(VoiceCodec.CODEBOOKS * frames) { VoiceCodec.MASK_CODE }
        val schedule = ReverbSampler.commitSchedule(steps)
        val rng = ReverbSampler.Mulberry32(seed)

        for (step in 0 until steps) {
            coroutineContext.ensureActive()
            val tokensTensor = Tensor.fromBlob(tokens, longArrayOf(VoiceCodec.CODEBOOKS.toLong(), frames.toLong()))
            val stepOut = active.backbone.execute("step", EValue.from(tokensTensor), cacheValue)
            if (stepOut.size < 3) throw VoiceException("Reverb step returned unexpected outputs.")
            val pass = ReverbSampler.StepPass(
                confidence = stepOut[0].toTensor().dataAsFloatArray,
                prediction = stepOut[1].toTensor().dataAsLongArray,
                held = stepOut[2].toTensor().dataAsFloatArray,
            )
            ReverbSampler.samplePass(
                tokens = tokens,
                frames = frames,
                pass = pass,
                step = step,
                schedule = schedule,
                remaskRatio = remaskRatio,
                rng = rng,
            )
        }

        // 3. Polish pass fills fine codebooks 2-7
        coroutineContext.ensureActive()
        val polishTokens = Tensor.fromBlob(tokens, longArrayOf(VoiceCodec.CODEBOOKS.toLong(), frames.toLong()))
        val refFramesTensor = Tensor.fromBlob(longArrayOf(refFrames.toLong()), longArrayOf(1L))
        val polishOut = active.backbone.execute("polish", EValue.from(polishTokens), EValue.from(refFramesTensor), cacheValue)
        val fineCodes = polishOut.firstOrNull()?.toTensor()?.dataAsLongArray
            ?: throw VoiceException("Reverb polish returned unexpected outputs.")
        val coarseOffset = 2 * frames
        val copyCount = min(fineCodes.size, tokens.size - coarseOffset)
        for (i in 0 until copyCount) {
            tokens[coarseOffset + i] = fineCodes[i]
        }

        // 4. Higgs Audio v2 codec decoder -> 24 kHz mono PCM
        coroutineContext.ensureActive()
        val decodeInput = Tensor.fromBlob(tokens, longArrayOf(VoiceCodec.CODEBOOKS.toLong(), frames.toLong()))
        val decodeOut = active.decoder.forward(EValue.from(decodeInput))
        val rawAudio = decodeOut.firstOrNull()?.toTensor()?.dataAsFloatArray
            ?: throw VoiceException("Reverb codec decoder returned no audio.")
        // The end cut takes the noise that can follow a sentence's last silence; mid-sentence it would take speech.
        return ReverbSampler.postprocess(rawAudio, endCut = if (endsSentence) ReverbSampler.DEFAULT_END_CUT else 0.0)
    }

    override suspend fun cloneVoice(
        samples24k: FloatArray,
        transcript: String,
        language: ReverbLanguage,
        onProgress: (Float) -> Unit,
    ): ClonedVoiceResult {
        val cleanTranscript = transcript.trim()
        if (cleanTranscript.isEmpty()) {
            throw VoiceException("Enter a transcript of what is spoken in the clip.")
        }
        val frameCount = min(samples24k.size / VoiceCodec.FRAME_SAMPLES, VoiceCodec.MAX_FRAMES)
        if (frameCount < VoiceCodec.MIN_FRAMES) {
            throw VoiceException("Voice recording must be at least ${VoiceCodec.MIN_SECONDS} seconds long.")
        }

        val session = requireSession()
        // Download ONLY the Higgs codec encoder lazily when cloning (never forces TTS backbone download first).
        val encoderFile = DexVoice.model(http, session, dir, VoiceModelKey.REVERB_CODEC_ENCODER_XNNPACK) { frac ->
            onProgress((frac * 0.9f).coerceIn(0f, 0.9f))
        }

        val clip = samples24k.copyOf(frameCount * VoiceCodec.FRAME_SAMPLES)
        val codes = withContext(Dispatchers.Default) {
            encoderMutex.withLock {
                val enc = encoderModule ?: Module.load(encoderFile.absolutePath, Module.LOAD_MODE_MMAP).apply {
                    loadMethod("forward")
                    encoderModule = this
                }
                val audioTensor = Tensor.fromBlob(clip, longArrayOf(frameCount.toLong(), VoiceCodec.FRAME_SAMPLES.toLong()))
                val outputs = enc.forward(EValue.from(audioTensor))
                val rawCodes = outputs.firstOrNull()?.toTensor()?.dataAsLongArray
                    ?: throw VoiceException("Voice encoder returned no codec codes.")
                if (rawCodes.size != VoiceCodec.CODEBOOKS * frameCount) {
                    throw VoiceException("Unexpected voice codec output size.")
                }
                IntArray(rawCodes.size) { i ->
                    rawCodes[i].coerceIn(0L, (VoiceCodec.CODES - 1).toLong()).toInt()
                }
            }
        }

        onProgress(0.95f)
        val speechFrames = ReverbSampler.speechFrames(clip, Voices.SAMPLE_RATE)
        val preparedTranscript = DexVoice.prepareText(http, session, cleanTranscript, language)
        val b64 = VoiceCodec.encodeCodesB64(codes)
        val duration = (frameCount.toDouble() / VoiceCodec.FRAME_RATE.toDouble() * 100.0).roundToInt() / 100.0
        onProgress(1f)
        return ClonedVoiceResult(
            codesB64 = b64,
            frames = frameCount,
            speechFrames = speechFrames,
            duration = duration,
            language = language,
            transcript = preparedTranscript,
        )
    }

    companion object {
        private const val MAX_PROMPT_TOKENS = 512

        val PRIMARY_TTS_BUNDLE = listOf(
            VoiceModelKey.REVERB_VULKAN_INT4,
            VoiceModelKey.REVERB_CODEC_DECODER_XNNPACK,
            VoiceModelKey.REVERB_TOKENIZER,
        )
    }
}
