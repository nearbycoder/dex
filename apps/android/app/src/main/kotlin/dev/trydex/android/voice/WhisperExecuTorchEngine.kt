package dev.trydex.android.voice

import dev.trydex.core.client.DexSession
import dev.trydex.core.client.DexVoice
import dev.trydex.core.client.VoiceException
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.VoiceModelKey
import dev.trydex.core.model.Voices
import dev.trydex.core.model.WhisperResult
import dev.trydex.core.model.WhisperTask
import dev.trydex.core.voice.HFTokenizer
import dev.trydex.core.voice.VoiceTranscriber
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
import kotlin.coroutines.coroutineContext
import kotlin.math.min

/**
 * On-device multilingual `whisper-base` speech-to-text and translation engine on Android using ExecuTorch 1.5.1
 * (Vulkan GPU int8 with automatic CPU XNNPACK int8 fallback). Downloads Whisper weights lazily ONLY when
 * the user transcribes or translates a voice clip (never on launch or during ordinary voice calls).
 */
class WhisperExecuTorchEngine(
    private val http: OkHttpClient,
    private val sessionProvider: () -> DexSession?,
    private val dir: File,
) : VoiceTranscriber {
    private val loadMutex = Mutex()
    private val runMutex = Mutex()
    @Volatile private var runner: Runner? = null

    private class Runner(
        val module: Module,
        val tokenizer: HFTokenizer,
        val sotToken: Int,
        val eotToken: Int,
        val transcribeToken: Int,
        val translateToken: Int,
        val noTimestampsToken: Int,
        val languageTokens: List<Pair<ReverbLanguage, Int>>,
    )

    private fun requireSession(): DexSession =
        sessionProvider() ?: throw VoiceException("Sign in again to transcribe voice clips.", 401)

    private suspend fun ensureLoaded(onProgress: (Float) -> Unit): Runner {
        runner?.let { return it }
        return loadMutex.withLock {
            runner?.let { return@withLock it }
            val session = requireSession()
            val files = DexVoice.ensureBundle(http, session, dir, PRIMARY_WHISPER_BUNDLE) { frac ->
                onProgress((frac * 0.85f).coerceIn(0f, 0.85f))
            }
            val vulkanFile = files[VoiceModelKey.WHISPER_BASE_VULKAN]
                ?: throw VoiceException("Whisper model file is missing.")
            val tokenizerFile = files[VoiceModelKey.WHISPER_TOKENIZER]
                ?: throw VoiceException("Whisper tokenizer file is missing.")

            withContext(Dispatchers.Default) {
                val module = try {
                    loadWhisperModule(vulkanFile)
                } catch (_: Throwable) {
                    val cpuFile = DexVoice.model(http, session, dir, VoiceModelKey.WHISPER_BASE_XNNPACK) { frac ->
                        onProgress((0.45f + frac * 0.4f).coerceIn(0f, 0.85f))
                    }
                    loadWhisperModule(cpuFile)
                }
                val tokenizer = HFTokenizer.fromFile(tokenizerFile)
                val sot = tokenizer.tokenToId("<|startoftranscript|>")
                    ?: throw VoiceException("Whisper tokenizer is missing <|startoftranscript|>.")
                val eot = tokenizer.tokenToId("<|endoftext|>")
                    ?: throw VoiceException("Whisper tokenizer is missing <|endoftext|>.")
                val transcribe = tokenizer.tokenToId("<|transcribe|>")
                    ?: throw VoiceException("Whisper tokenizer is missing <|transcribe|>.")
                val translate = tokenizer.tokenToId("<|translate|>")
                    ?: throw VoiceException("Whisper tokenizer is missing <|translate|>.")
                val noTimestamps = tokenizer.tokenToId("<|notimestamps|>")
                    ?: throw VoiceException("Whisper tokenizer is missing <|notimestamps|>.")
                val langTokens = ReverbLanguage.entries.mapNotNull { lang ->
                    tokenizer.tokenToId("<|${lang.id}|>")?.let { lang to it }
                }
                Runner(module, tokenizer, sot, eot, transcribe, translate, noTimestamps, langTokens).also {
                    runner = it
                }
            }
        }
    }

    private fun loadWhisperModule(file: File): Module {
        val mod = Module.load(file.absolutePath, Module.LOAD_MODE_MMAP)
        try {
            mod.loadMethod("encode")
            mod.loadMethod("decode")
            return mod
        } catch (t: Throwable) {
            runCatching { mod.destroy() }
            throw t
        }
    }

    override suspend fun transcribe(
        samples16k: FloatArray,
        language: ReverbLanguage?,
        task: WhisperTask,
        onProgress: (Float) -> Unit,
    ): WhisperResult {
        if (samples16k.size < MIN_CHUNK_SAMPLES) {
            throw VoiceException("Audio clip is too short to transcribe.")
        }
        val active = ensureLoaded(onProgress)
        return withContext(Dispatchers.Default) {
            runMutex.withLock {
                val parts = ArrayList<String>()
                var detectedLanguage = language ?: ReverbLanguage.En
                var offset = 0

                while (offset < samples16k.size) {
                    coroutineContext.ensureActive()
                    val end = min(samples16k.size, offset + MAX_CHUNK_SAMPLES)
                    val chunk = samples16k.copyOfRange(offset, end)
                    offset = end
                    if (chunk.size < MIN_CHUNK_SAMPLES) continue

                    val audioTensor = Tensor.fromBlob(chunk, longArrayOf(chunk.size.toLong()))
                    val encOut = active.module.execute("encode", EValue.from(audioTensor))
                    val encodings = encOut.firstOrNull() ?: throw VoiceException("Whisper encoder returned no features.")

                    val langToken: Int
                    val explicitId = language?.let { active.tokenizer.tokenToId("<|${it.id}|>") }
                    if (explicitId != null) {
                        langToken = explicitId
                        decodeLogits(active.module, active.sotToken, 0, encodings)
                    } else {
                        val firstLogits = decodeLogits(active.module, active.sotToken, 0, encodings)
                        var bestLang = ReverbLanguage.En
                        var bestId = active.languageTokens.firstOrNull()?.second ?: (active.sotToken + 1)
                        var bestScore = -Float.MAX_VALUE
                        for ((lang, id) in active.languageTokens) {
                            if (id < firstLogits.size && firstLogits[id] > bestScore) {
                                bestScore = firstLogits[id]
                                bestLang = lang
                                bestId = id
                            }
                        }
                        langToken = bestId
                        if (parts.isEmpty()) detectedLanguage = bestLang
                    }

                    val taskToken = if (task == WhisperTask.Translate) active.translateToken else active.transcribeToken
                    decodeLogits(active.module, langToken, 1, encodings)
                    decodeLogits(active.module, taskToken, 2, encodings)
                    val promptFinalLogits = decodeLogits(active.module, active.noTimestampsToken, 3, encodings)

                    var nextToken = argmax(promptFinalLogits)
                    var position = 4
                    val generated = ArrayList<Int>(64)
                    val maxNew = MAX_SEQ_LEN - 4

                    while (generated.size < maxNew && nextToken != active.eotToken) {
                        coroutineContext.ensureActive()
                        generated.add(nextToken)
                        val logits = decodeLogits(active.module, nextToken, position, encodings)
                        nextToken = argmax(logits)
                        position++
                    }

                    val text = active.tokenizer.decode(IntArray(generated.size) { generated[it] }, skipSpecialTokens = true).trim()
                    if (text.isNotEmpty()) parts.add(text)
                }

                onProgress(1f)
                val combined = parts.joinToString(" ").trim()
                val outputLang = if (task == WhisperTask.Translate) ReverbLanguage.En else detectedLanguage
                WhisperResult(text = combined, language = outputLang)
            }
        }
    }

    private fun decodeLogits(module: Module, token: Int, position: Int, encodings: EValue): FloatArray {
        val tokenTensor = Tensor.fromBlob(longArrayOf(token.toLong()), longArrayOf(1L, 1L))
        val posTensor = Tensor.fromBlob(longArrayOf(position.toLong()), longArrayOf(1L))
        val out = module.execute("decode", EValue.from(tokenTensor), EValue.from(posTensor), encodings)
        return out.firstOrNull()?.toTensor()?.dataAsFloatArray
            ?: throw VoiceException("Whisper decoder returned no logits.")
    }

    private fun argmax(values: FloatArray): Int {
        var bestIdx = 0
        var bestVal = -Float.MAX_VALUE
        for (i in values.indices) {
            if (values[i] > bestVal) {
                bestVal = values[i]
                bestIdx = i
            }
        }
        return bestIdx
    }

    companion object {
        private const val MAX_SEQ_LEN = 128
        private const val MIN_CHUNK_SAMPLES = 201
        private const val MAX_CHUNK_SAMPLES = 29 * Voices.WHISPER_SAMPLE_RATE // 464,000 samples (29 s)

        val PRIMARY_WHISPER_BUNDLE = listOf(
            VoiceModelKey.WHISPER_BASE_VULKAN,
            VoiceModelKey.WHISPER_TOKENIZER,
        )
    }
}
