package dev.trydex.core.voice

import dev.trydex.core.model.CallReply
import dev.trydex.core.model.ClonedVoiceResult
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.Voice
import dev.trydex.core.model.VoicePhraseStream
import dev.trydex.core.model.Voices
import dev.trydex.core.model.WhisperResult
import dev.trydex.core.model.WhisperTask
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * One voice call (apps/web/src/client/voice/call.ts): speech recognition hears you, what you say goes
 * to the conversation ([send]), and the reply, fed in with [reply] as it streams, is spoken a sentence at a time
 * on-device by Reverb-TTS. Talking over them stops them.
 *
 * Everything runs on [scope]'s thread (the main thread in the app, where Android's recognizer lives): the recognizer's
 * events come there, and the model and the network work off it inside [Speech].
 */
class VoiceCall(
    private val voice: Voice,
    private val send: suspend (String) -> Unit,
    private val recognition: Recognition,
    private val speech: Speech,
    private val player: CallPlayer,
    scope: CoroutineScope,
    private val voiceUpdatedAt: Long? = null,
    private val language: ReverbLanguage? = null,
    private val onInterrupt: suspend () -> Unit = {},
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val job = SupervisorJob(scope.coroutineContext[Job])
    private val work = CoroutineScope(scope.coroutineContext + job)

    private val snapshot = MutableStateFlow(CallSnapshot())
    val state: StateFlow<CallSnapshot> = snapshot.asStateFlow()

    private var listening = false
    /** Bumped when a recognition session is dropped: its late events are ignored. */
    private var session = 0
    /** The current session has heard something (so a turn that ends while it runs starts a fresh one). */
    private var sessionHeard = false
    private var finalText = ""
    private var interim = ""
    /** Your words so far, and when they last changed: a turn ends a pause after that. */
    private var lastWords: List<String> = emptyList()
    private var lastWordsAt = 0L
    private var turnTimer: Job? = null
    /** Bumped when they're cut off: work for an older reply is dropped. */
    private var generation = 0
    private var nextTurnId = 1
    private var activeAssistantTurnId: Int? = null
    private var pending = 0
    /** A short phrase waiting a moment to be read with the next one, so it isn't read alone. */
    private var held = ""
    private var heldTimer: Job? = null
    /** The phrase queued last: the next one starts the pause its end calls for after it. */
    private var lastPhrase = ""
    private var speaker: Job? = null
    private var batches = Channel<Batch>(Channel.UNLIMITED)
    private var stream = VoicePhraseStream()
    private var replyKey: String? = null
    private var unsaid: String? = null
    private var replyDone = true
    private var waitingForReply = false
    /** What they said in the last while, so the microphone hearing the speaker isn't taken for you. */
    private val recentlySaid = ArrayDeque<Said>()

    /** A phrase to read; [gap]: the pause before it, after the phrase before. */
    private class Batch(val text: String, val generation: Int, val gap: Double)
    private class Said(val words: List<String>, val at: Long)

    init {
        player.onIdle = { work.launch { settle() } }
    }

    private val over get() = snapshot.value.over

    /** Starts the call: listening at once, and their voice loading (downloaded the first time). */
    fun start() {
        listen()
        work.launch {
            try {
                val warm = launch { runCatching { speech.warmVoice(voice, voiceUpdatedAt) } }
                speech.load { fraction -> update { copy(downloading = fraction) } }
                warm.join()
                if (over) return@launch
                // A reply already playing keeps speaking; one being read waits as thinking.
                val phase = when {
                    player.busy -> CallPhase.Speaking
                    speaking() || waitingForReply || !replyDone -> CallPhase.Thinking
                    else -> CallPhase.Listening
                }
                update { copy(downloading = null, phase = phase) }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                fail(error.message ?: "Their voice couldn't load.")
            }
        }
    }

    /** The reply after your latest words; call it whenever the chat changes. */
    fun reply(reply: CallReply?) {
        if (reply == null || over) return
        // One you cut off (or one from before the call) stays unsaid, however much more of it streams in.
        if (reply.key == unsaid) return
        if (reply.key != replyKey) {
            val before = replyKey == null && !waitingForReply
            replyKey = reply.key
            stream = VoicePhraseStream()
            activeAssistantTurnId = null
            // A short phrase the last message ended on is still theirs to say, before this one.
            flushHeld()
            if (before) {
                unsaid = reply.key
                return
            }
        }
        replyDone = reply.done
        val phrases = if (reply.done) stream.take(reply.text) + stream.rest(reply.text) else stream.take(reply.text)
        if (phrases.isNotEmpty() || reply.done) waitingForReply = false
        for (phrase in phrases) queue(phrase)
        if (reply.done) flushHeld()
        settle()
    }

    fun setMuted(muted: Boolean) {
        if (over) return
        update { copy(muted = muted, holding = if (muted) false else holding, micLevel = if (muted) 0f else micLevel) }
        if (muted) stopListening() else if (!snapshot.value.pushToTalk || snapshot.value.holding) listen()
    }

    /** Switches between continuous hands-free listening and hold-to-talk (release to send immediately at 0ms). */
    fun setPushToTalk(enabled: Boolean) {
        if (over || snapshot.value.pushToTalk == enabled) return
        turnTimer?.cancel()
        finalText = ""
        interim = ""
        lastWords = emptyList()
        update { copy(pushToTalk = enabled, holding = false, heard = "", micLevel = 0f) }
        if (enabled) stopListening() else if (!snapshot.value.muted) listen()
    }

    /** Begins recording in hold-to-talk mode: silences any active reply and listens until [endHold]. */
    fun beginHold() {
        val current = snapshot.value
        if (over || current.muted || !current.pushToTalk || current.holding) return
        turnTimer?.cancel()
        finalText = ""
        interim = ""
        lastWords = emptyList()
        cutOff(abortServer = true)
        update { copy(holding = true, heard = "", saying = "", phase = CallPhase.Listening) }
        listen()
    }

    /** Releases hold-to-talk: sends what was heard right away with zero silence timeout. */
    fun endHold() {
        if (!snapshot.value.holding) return
        update { copy(holding = false, micLevel = 0f) }
        if (heardSoFar().isNotEmpty()) endTurn() else stopListening()
    }

    /** Flushes whatever you've said so far immediately without waiting for the silence timer. */
    fun sendNow() {
        if (over) return
        if (heardSoFar().isNotEmpty()) endTurn()
    }

    /** Cuts off their current reply immediately (silences audio and aborts the in-flight server run). */
    fun interrupt() {
        if (over) return
        cutOff(abortServer = true)
    }

    /** Stops everything. */
    fun end() = finish(null)

    /** How loud they are right now, 0 to 1, for the face. */
    fun level(): Float = if (player.busy) player.level() else 0f

    private fun update(change: CallSnapshot.() -> CallSnapshot) = snapshot.update { current ->
        val next = current.change()
        // Once over, it stays over.
        if (current.over) next.copy(phase = current.phase) else next
    }

    private fun fail(message: String) = finish(message)

    private fun finish(error: String?) {
        if (over) return
        snapshot.update { it.copy(phase = if (error != null) CallPhase.Failed else CallPhase.Ended, error = error ?: it.error, downloading = null) }
        generation++
        turnTimer?.cancel()
        dropHeld()
        silence()
        stopListening()
        recognition.close()
        player.close()
        job.cancel()
    }

    // ── Hearing you ─────────────────────────────────────────────────────────────

    private fun listen() {
        if (listening || snapshot.value.muted || over) return
        if (snapshot.value.pushToTalk && !snapshot.value.holding) return
        val id = ++session
        listening = true
        sessionHeard = false
        recognition.start { event -> if (id == session) heard(event) }
    }

    private fun stopListening() {
        if (!listening) return
        session++
        listening = false
        update { copy(micLevel = 0f) }
        recognition.cancel()
    }

    private fun heardSoFar() = "$finalText $interim".trim()

    private fun heard(event: RecognitionEvent) {
        when (event) {
            is RecognitionEvent.Partial -> {
                if (event.text.isNotBlank()) sessionHeard = true
                interim = if (isEcho(event.text)) "" else event.text.trim()
                hearing()
            }
            is RecognitionEvent.Final -> {
                if (event.text.isNotBlank()) sessionHeard = true
                if (!isEcho(event.text)) finalText = "$finalText ${event.text}".trim()
                interim = ""
                hearing()
            }
            is RecognitionEvent.Level -> {
                val active = !snapshot.value.muted && (!snapshot.value.pushToTalk || snapshot.value.holding)
                if (active && !over) update { copy(micLevel = event.level.coerceIn(0f, 1f)) }
            }
            // Recognition stops after each utterance (and after a silence), maybe mid-thought: it's started again for the
            // whole call, what it heard stays part of your turn, and the next session's words follow on. The pause timer
            // decides when you're done, not the recognizer.
            RecognitionEvent.Ended -> {
                session++
                listening = false
                update { copy(micLevel = 0f) }
                if (interim.isNotEmpty()) {
                    finalText = heardSoFar()
                    interim = ""
                }
                if (!snapshot.value.pushToTalk || snapshot.value.holding) relisten()
                armTurnTimer()
            }
            is RecognitionEvent.Failed -> fail(event.message)
        }
    }

    private fun relisten() {
        work.launch {
            delay(RESTART_MS)
            listen()
        }
    }

    private fun hearing() {
        val heard = heardSoFar()
        if (heard.isEmpty()) return
        val words = Voices.words(heard)
        if (words != lastWords) {
            lastWords = words
            lastWordsAt = clock()
        }
        // You talking over them: they stop.
        if (!snapshot.value.pushToTalk && speaking() && words.size >= 2) cutOff(abortServer = true)
        update { copy(heard = heard) }
        armTurnTimer()
    }

    /**
     * Sends what you've said once you've paused long enough after your last new words: [END_OF_TURN_MS], or
     * [TRAILING_END_OF_TURN_MS] when they trail off mid-thought ("and", "the", "um"). Hold-to-talk sends on release.
     */
    private fun armTurnTimer() {
        turnTimer?.cancel()
        val heard = heardSoFar()
        if (heard.isEmpty() || snapshot.value.pushToTalk || over) return
        val wait = (lastWordsAt + Voices.endOfTurnDelay(heard) - clock()).coerceAtLeast(0L)
        turnTimer = work.launch {
            delay(wait)
            endTurn()
        }
    }

    private fun appendTurn(role: CallTurn.Role, text: String) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        if (role == CallTurn.Role.Assistant && activeAssistantTurnId != null) {
            val targetId = activeAssistantTurnId
            update {
                copy(turns = turns.map { if (it.id == targetId) it.copy(text = "${it.text} $clean".trim()) else it })
            }
            return
        }
        val id = nextTurnId++
        activeAssistantTurnId = if (role == CallTurn.Role.Assistant) id else null
        update { copy(turns = (turns + CallTurn(id, role, clean)).takeLast(6)) }
    }

    /** Whether recognized words are mostly what they've just been saying (the speaker heard through the microphone). */
    private fun isEcho(text: String): Boolean {
        val heard = Voices.words(text)
        if (heard.isEmpty()) return false
        val now = clock()
        recentlySaid.removeAll { now - it.at >= 15_000 }
        if (!speaking() && recentlySaid.none { now - it.at < 2_000 }) return false
        val said = recentlySaid.flatMapTo(HashSet()) { it.words }
        return heard.count { it in said }.toDouble() / heard.size >= 0.6
    }

    /** You've stopped talking: what you said goes to them. */
    private fun endTurn() {
        turnTimer?.cancel()
        turnTimer = null
        val text = heardSoFar()
        finalText = ""
        interim = ""
        lastWords = emptyList()
        if (text.isEmpty() || over) return
        // What's still coming for these words would come back as a new turn: a session that heard them goes, and a new
        // one starts. One that started after them (the recognizer ended by itself) keeps listening.
        if (listening && (sessionHeard || snapshot.value.pushToTalk)) {
            stopListening()
            if (!snapshot.value.pushToTalk) relisten()
        }
        cutOff(abortServer = false)
        waitingForReply = true
        replyDone = false
        appendTurn(CallTurn.Role.User, text)
        update { copy(heard = text, saying = "", phase = if (downloading != null) CallPhase.Starting else CallPhase.Thinking) }
        work.launch {
            try {
                send(text)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                waitingForReply = false
                update { copy(error = error.message ?: "That didn't send.", phase = CallPhase.Listening) }
            }
        }
    }

    // ── Their voice ─────────────────────────────────────────────────────────────

    private fun speaking() = player.busy || pending > 0 || held.isNotEmpty()

    /** Queues a phrase of their reply. A short one ("Got it.") waits a moment to be read with the next one. */
    private fun queue(phrase: String) {
        val text = Voices.finished(phrase.trim())
        if (text.isBlank()) return
        held = if (held.isEmpty()) text else "$held $text"
        if (!Voices.isShortPhrase(held)) return flushHeld()
        if (heldTimer == null) {
            heldTimer = work.launch {
                delay(Voices.SHORT_PHRASE_HOLD_MS)
                heldTimer = null
                flushHeld()
                settle()
            }
        }
    }

    private fun flushHeld() {
        heldTimer?.cancel()
        heldTimer = null
        val text = held
        held = ""
        if (text.isNotEmpty()) say(text)
    }

    private fun dropHeld() {
        heldTimer?.cancel()
        heldTimer = null
        held = ""
    }

    /** Reads a phrase out after whatever is already queued, a beat after the one before; the next synthesizes while it plays. */
    private fun say(text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        val gap = if (lastPhrase.isEmpty()) 0.0 else ReverbSampler.pauseAfter(lastPhrase)
        lastPhrase = trimmed
        pending++
        batches.trySend(Batch(trimmed, generation, gap))
        if (speaker == null) {
            val queue = batches
            speaker = work.launch { for (batch in queue) speak(batch) }
        }
    }

    private suspend fun speak(batch: Batch) {
        try {
            if (batch.generation != generation || over) return
            var started = false
            speech.synthesizeStream(batch.text, voice, language, voiceUpdatedAt) { samples ->
                if (batch.generation != generation || over) return@synthesizeStream
                if (samples.isEmpty()) return@synthesizeStream
                val firstChunk = !started
                if (firstChunk) {
                    started = true
                    recentlySaid += Said(Voices.words(batch.text), clock())
                }
                // A beat after the phrase before while it's still playing (once it's done, the wait for this one was the beat).
                val audio = if (firstChunk && batch.gap > 0 && player.busy) withSilenceBefore(samples, batch.gap) else samples
                if (snapshot.value.phase != CallPhase.Speaking) update { copy(phase = CallPhase.Speaking) }
                // The caption follows the voice: it changes when the first chunk of this phrase starts playing.
                player.play(audio) {
                    if (firstChunk) {
                        work.launch {
                            if (batch.generation == generation) {
                                appendTurn(CallTurn.Role.Assistant, batch.text)
                                update { copy(saying = batch.text) }
                            }
                        }
                    }
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (batch.generation == generation) update { copy(error = error.message ?: "Their voice isn't available right now.") }
        } finally {
            if (batch.generation == generation) {
                pending--
                settle()
            }
        }
    }

    private fun silence() {
        speaker?.cancel()
        speaker = null
        batches.close()
        batches = Channel(Channel.UNLIMITED)
        pending = 0
        player.stop()
    }

    /** You spoke over them (or tapped Interrupt): the rest of their reply goes unsaid. */
    private fun cutOff(abortServer: Boolean = false) {
        val active = speaking() || waitingForReply || !replyDone
        if (!active) return
        generation++
        dropHeld()
        silence()
        lastPhrase = ""
        unsaid = replyKey
        replyDone = true
        waitingForReply = false
        update { copy(saying = "", phase = CallPhase.Listening) }
        if (abortServer) {
            work.launch { runCatching { onInterrupt() } }
        }
    }

    /** Back to listening once they've said everything and the reply is over. */
    private fun settle() {
        if (over || speaking()) return
        val phase = snapshot.value.phase
        if (waitingForReply || !replyDone) {
            if (phase != CallPhase.Starting) update { copy(phase = CallPhase.Thinking, saying = "") }
            return
        }
        if (phase != CallPhase.Listening && phase != CallPhase.Starting) update { copy(phase = CallPhase.Listening, saying = "") }
    }

    companion object {
        /** How long after your last new words a pause counts as the end of what you're saying. */
        const val END_OF_TURN_MS = Voices.END_OF_TURN_MS
        /** The same, when your words so far trail off mid-thought ("and", "the", "um", a comma). */
        const val TRAILING_END_OF_TURN_MS = Voices.TRAILING_END_OF_TURN_MS
        /** The pause before recognition starts again after it stops. */
        const val RESTART_MS = 100L
    }
}

enum class CallPhase { Starting, Listening, Thinking, Speaking, Ended, Failed }

/** One back-and-forth conversational turn displayed on the call screen. */
data class CallTurn(val id: Int, val role: Role, val text: String) {
    enum class Role { User, Assistant }
}

data class CallSnapshot(
    val phase: CallPhase = CallPhase.Starting,
    /** What you're saying now (recognition's running guess), or just said. */
    val heard: String = "",
    /** The sentence they're saying. */
    val saying: String = "",
    val muted: Boolean = false,
    /** Hold-to-talk mode: hold to speak and release to send immediately at 0ms. */
    val pushToTalk: Boolean = false,
    /** True while holding to talk in push-to-talk mode. */
    val holding: Boolean = false,
    /** Live microphone input energy (0..1) while listening. */
    val micLevel: Float = 0f,
    /** Recent back-and-forth turns on this call. */
    val turns: List<CallTurn> = emptyList(),
    /** The voice's first download, 0 to 1, while it's under way. */
    val downloading: Float? = null,
    val error: String? = null,
) {
    val over: Boolean get() = phase == CallPhase.Ended || phase == CallPhase.Failed

    /** The call's status line. */
    val status: String get() = when {
        downloading != null -> "Getting their voice ready… ${(downloading * 100).roundToInt()}%"
        muted && !over -> "Muted"
        pushToTalk && phase == CallPhase.Listening -> if (holding) "Listening — release to send" else "Hold mic to talk"
        else -> when (phase) {
            CallPhase.Starting -> "Getting their voice ready…"
            CallPhase.Listening -> "Listening"
            CallPhase.Thinking -> "Thinking…"
            CallPhase.Speaking -> "Speaking"
            CallPhase.Ended, CallPhase.Failed -> "Call ended"
        }
    }
}

/** What recognition reports: your words as they come, live mic energy, the final words of an utterance, its end, or failure. */
sealed interface RecognitionEvent {
    data class Partial(val text: String) : RecognitionEvent
    data class Final(val text: String) : RecognitionEvent
    data class Level(val level: Float) : RecognitionEvent
    data object Ended : RecognitionEvent
    data class Failed(val message: String) : RecognitionEvent
}

/** The device's speech recognition: one session at a time, ending on its own after each utterance ([RecognitionEvent.Ended]). */
interface Recognition {
    /** Starts a session; its events come on the call's thread until it ends or is cancelled. */
    fun start(onEvent: (RecognitionEvent) -> Unit)
    /** Drops the session without further events. */
    fun cancel()
    fun close()
}

/** On-device Reverb-TTS speech synthesizer (lazy model download on first use). */
interface Speech {
    /** Gets the TTS model ready, downloading it the first time ([onProgress] from 0 to 1). */
    suspend fun load(onProgress: (Float) -> Unit = {})
    /** Pre-warms [voice]'s reference in parallel with [load] so the first phrase plays without a network wait. */
    suspend fun warmVoice(voice: Voice, updatedAt: Long? = null) {}
    /** Silently warms models & voice in the background ONLY if already downloaded on disk (zero unrequested network download). */
    suspend fun warmIfCached(voice: Voice, updatedAt: Long? = null) {}
    /** Synthesizes [text] in [voice] as 24 kHz mono float PCM samples. */
    suspend fun synthesize(
        text: String,
        voice: Voice,
        language: ReverbLanguage? = null,
        updatedAt: Long? = null,
    ): FloatArray
    /** Streams 24 kHz mono float PCM chunks as soon as each audio chunk finishes decoding. */
    suspend fun synthesizeStream(
        text: String,
        voice: Voice,
        language: ReverbLanguage? = null,
        updatedAt: Long? = null,
        onChunk: suspend (FloatArray) -> Unit,
    ) {
        val samples = synthesize(text, voice, language, updatedAt)
        if (samples.isNotEmpty()) onChunk(samples)
    }
}

/** On-device Whisper speech-to-text & translation (lazy model download only when transcribing a voice clip). */
interface VoiceTranscriber {
    suspend fun transcribe(
        samples16k: FloatArray,
        language: ReverbLanguage? = null,
        task: WhisperTask = WhisperTask.Transcribe,
        onProgress: (Float) -> Unit = {},
    ): WhisperResult
}

/** On-device Higgs Audio v2 voice encoder for zero-shot voice cloning (lazy encoder download only when cloning). */
interface VoiceCloner {
    suspend fun cloneVoice(
        samples24k: FloatArray,
        transcript: String,
        language: ReverbLanguage,
        onProgress: (Float) -> Unit = {},
    ): ClonedVoiceResult
}

/** Plays their voice: each piece right after the one before, without gaps. */
interface CallPlayer {
    /** Queues [samples] after what's queued; [onStart] (on any thread) when they begin to play. */
    fun play(samples: FloatArray, onStart: () -> Unit = {})
    /** Stops at once and drops what's queued. */
    fun stop()
    /** Whether anything is playing or queued. */
    val busy: Boolean
    /** How loud what's playing now is, 0 to 1. */
    fun level(): Float
    /** Called (on any thread) when everything queued has played. */
    var onIdle: (() -> Unit)?
    fun close()
}
