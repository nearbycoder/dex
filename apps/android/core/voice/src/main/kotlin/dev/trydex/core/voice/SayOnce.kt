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
        for (sentence in sentences) {
            speech.synthesizeStream(sentence, voice, language, updatedAt) { samples ->
                if (samples.isNotEmpty()) player.play(samples)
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
