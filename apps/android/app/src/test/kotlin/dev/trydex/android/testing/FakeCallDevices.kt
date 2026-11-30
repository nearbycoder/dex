package dev.trydex.android.testing

import dev.trydex.android.voice.CallDevices
import dev.trydex.core.model.ClonedVoiceResult
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.Voice
import dev.trydex.core.model.VoiceCodec
import dev.trydex.core.model.WhisperResult
import dev.trydex.core.model.WhisperTask
import dev.trydex.core.voice.CallPlayer
import dev.trydex.core.voice.Recognition
import dev.trydex.core.voice.RecognitionEvent
import dev.trydex.core.voice.Speech
import dev.trydex.core.voice.VoiceCloner
import dev.trydex.core.voice.VoiceTranscriber

/**
 * Calls and voice cloning without a microphone or ExecuTorch models: tests drive recognition events,
 * each synthesized sentence "plays" as one sample, and the speaker finishes when told.
 */
class FakeCallDevices : CallDevices {
    var unavailableReason: String? = null
    val recognitions = mutableListOf<FakeRecognition>()
    val players = mutableListOf<FakePlayer>()
    val synthesized = mutableListOf<Pair<String, Voice>>()
    var claims = 0
    var releases = 0

    override val speech = object : Speech {
        override suspend fun load(onProgress: (Float) -> Unit) = onProgress(1f)
        override suspend fun synthesize(
            text: String,
            voice: Voice,
            language: ReverbLanguage?,
            updatedAt: Long?,
        ): FloatArray {
            synthesized += text to voice
            return floatArrayOf(0.5f)
        }
    }

    override val cloner = object : VoiceCloner {
        override suspend fun cloneVoice(
            samples24k: FloatArray,
            transcript: String,
            language: ReverbLanguage,
            onProgress: (Float) -> Unit,
        ): ClonedVoiceResult {
            onProgress(1f)
            val frames = VoiceCodec.MIN_FRAMES
            val codes = IntArray(VoiceCodec.CODEBOOKS * frames) { it % VoiceCodec.CODES }
            return ClonedVoiceResult(
                codesB64 = VoiceCodec.encodeCodesB64(codes),
                frames = frames,
                speechFrames = frames,
                duration = frames.toDouble() / VoiceCodec.FRAME_RATE,
                language = language,
                transcript = transcript,
            )
        }
    }

    override val transcriber = object : VoiceTranscriber {
        override suspend fun transcribe(
            samples16k: FloatArray,
            language: ReverbLanguage?,
            task: WhisperTask,
            onProgress: (Float) -> Unit,
        ): WhisperResult {
            onProgress(1f)
            return WhisperResult(
                text = if (task == WhisperTask.Translate) "Translated sample text." else "Transcribed sample text.",
                language = if (task == WhisperTask.Translate) ReverbLanguage.En else (language ?: ReverbLanguage.En),
            )
        }
    }

    override fun unavailable() = unavailableReason
    override fun recognition() = FakeRecognition().also { recognitions += it }
    override fun player(preview: Boolean) = FakePlayer(preview).also { players += it }
    override fun claimAudio(): () -> Unit {
        claims++
        return { releases++ }
    }

    class FakeRecognition : Recognition {
        private var listener: ((RecognitionEvent) -> Unit)? = null
        val listening get() = listener != null
        var closed = false
        override fun start(onEvent: (RecognitionEvent) -> Unit) {
            listener = onEvent
        }
        override fun cancel() {
            listener = null
        }
        override fun close() {
            listener = null
            closed = true
        }
        /** Call on the main thread. */
        fun hear(vararg events: RecognitionEvent) = events.forEach { event ->
            val current = listener
            // Like Android's, a session is over once it ends.
            if (event == RecognitionEvent.Ended) listener = null
            current?.invoke(event)
        }
    }

    class FakePlayer(val preview: Boolean) : CallPlayer {
        var queued = 0
        var played = 0
        var closed = false
        override var onIdle: (() -> Unit)? = null
        override fun play(samples: FloatArray, onStart: () -> Unit) {
            queued++
            played++
            onStart()
        }
        override fun stop() {
            queued = 0
        }
        override val busy get() = queued > 0
        override fun level() = 0.3f
        override fun close() {
            closed = true
        }
        /** Everything queued has played. Call on the main thread. */
        fun drain() {
            queued = 0
            onIdle?.invoke()
        }
    }
}
