package dev.trydex.core.voice

import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.Voice
import dev.trydex.core.model.Voices
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume

/**
 * Says one line in a voice, for trying voices out (sidekicks, agents, settings; call.ts `sayOnce`): loads the
 * on-device Reverb-TTS model (reporting download progress), synthesizes each sentence and plays it, and returns
 * once the last piece has played. Cancelling cuts it short. [player] is this line's alone: it's closed at the end.
 */
suspend fun sayOnce(
    speech: Speech,
    player: CallPlayer,
    text: String,
    voice: Voice,
    language: ReverbLanguage? = null,
    updatedAt: Long? = null,
    onProgress: (Float) -> Unit = {},
) {
    try {
        coroutineScope {
            val warm = launch { runCatching { speech.warmVoice(voice, updatedAt) } }
            speech.load(onProgress)
            warm.join()
        }
        val sentences = Voices.sentences(text).ifEmpty { listOf(text.trim()).filter { it.isNotEmpty() } }
        var previous: String? = null
        for (sentence in sentences) {
            // A beat between sentences, as on a call, while the one before is still playing.
            var gap = previous?.let { ReverbSampler.pauseAfter(it) } ?: 0.0
            previous = sentence
            speech.synthesizeStream(sentence, voice, language, updatedAt) { samples ->
                if (samples.isEmpty()) return@synthesizeStream
                player.play(if (gap > 0 && player.busy) withSilenceBefore(samples, gap) else samples)
                gap = 0.0
            }
        }
        // Until the last piece has played.
        suspendCancellableCoroutine { done ->
            player.onIdle = { if (done.isActive) done.resume(Unit) }
            if (!player.busy && done.isActive) done.resume(Unit)
        }
    } finally {
        player.stop()
        player.close()
    }
}

/** [samples] after [seconds] of silence. */
internal fun withSilenceBefore(samples: FloatArray, seconds: Double): FloatArray {
    val silence = (seconds * Voices.SAMPLE_RATE).toInt()
    if (silence <= 0) return samples
    return FloatArray(silence + samples.size).also { System.arraycopy(samples, 0, it, silence, samples.size) }
}
