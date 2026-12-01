package dev.trydex.core.voice

import com.google.common.truth.Truth.assertThat
import dev.trydex.core.client.VoiceException
import dev.trydex.core.model.CallReply
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.Voice
import dev.trydex.core.model.Voices
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test

/** A call's turn-taking, talking over them, and the order of what they say, with a scripted recognizer, voice, and speaker. */
@OptIn(ExperimentalCoroutinesApi::class)
class VoiceCallTest {
    private class FakeRecognition : Recognition {
        var listener: ((RecognitionEvent) -> Unit)? = null
        var starts = 0
        var cancels = 0
        var closed = false
        override fun start(onEvent: (RecognitionEvent) -> Unit) {
            starts++
            listener = onEvent
        }
        override fun cancel() {
            cancels++
            listener = null
        }
        override fun close() {
            closed = true
        }
        fun hear(event: RecognitionEvent) = listener!!.invoke(event)
    }

    /** Each sentence is synthesized directly; its audio is one sample, the sentence's number, so what played can be read back. */
    private class FakeSpeech : Speech {
        val requests = mutableListOf<String>()
        val synthesized = mutableListOf<Pair<String, Voice>>()
        val gates = mutableMapOf<String, CompletableDeferred<Unit>>()
        var loadError: Exception? = null
        val load = CompletableDeferred<Unit>().apply { complete(Unit) }
        override suspend fun load(onProgress: (Float) -> Unit) {
            onProgress(0.5f)
            load.await()
            loadError?.let { throw it }
        }
        override suspend fun synthesize(
            text: String,
            voice: Voice,
            language: ReverbLanguage?,
            updatedAt: Long?,
        ): FloatArray {
            requests += text
            gates[text]?.await()
            synthesized += text to voice
            return floatArrayOf(synthesized.size.toFloat())
        }
    }

    private class FakePlayer : CallPlayer {
        /** The pieces waiting to be heard; the first is playing. */
        val queued = mutableListOf<FloatArray>()
        /** Every piece played, in order. */
        val pieces = mutableListOf<FloatArray>()
        val played get() = pieces.flatMap { it.toList() }
        var stops = 0
        var closed = false
        override var onIdle: (() -> Unit)? = null
        override fun play(samples: FloatArray, onStart: () -> Unit) {
            // Nothing before it: it starts at once; else when what's ahead of it has played.
            if (queued.isEmpty()) onStart() else waiting += onStart
            queued += samples
            pieces += samples
        }
        private val waiting = mutableListOf<() -> Unit>()
        /** The piece playing now has finished; the next starts. */
        fun next() {
            queued.removeAt(0)
            if (queued.isEmpty()) onIdle?.invoke() else waiting.removeAt(0).invoke()
        }
        override fun stop() {
            stops++
            queued.clear()
            waiting.clear()
        }
        override val busy get() = queued.isNotEmpty()
        override fun level() = 0.5f
        override fun close() {
            closed = true
        }
        /** Everything queued has played. */
        fun drain() {
            queued.clear()
            waiting.clear()
            onIdle?.invoke()
        }
    }

    private class Setup(scope: TestScope) {
        val recognition = FakeRecognition()
        val speech = FakeSpeech()
        val player = FakePlayer()
        val sent = mutableListOf<String>()
        val call = VoiceCall(Voice.M2, { sent += it }, recognition, speech, player, scope.backgroundScope) { scope.testScheduler.currentTime }
        val phase get() = call.state.value.phase
        /** What was said aloud, in order (the pauses between phrases are silence). */
        fun said() = player.played.filter { it > 0f }.map { speech.synthesized[it.toInt() - 1].first }
    }

    private fun TestScope.started(): Setup = Setup(this).also {
        it.call.start()
        runCurrent()
    }

    @Test fun youTalkAPauseSendsItAndTheirReplyIsReadAsItStreams() = runTest {
        val s = started()
        assertThat(s.phase).isEqualTo(CallPhase.Listening)
        assertThat(s.recognition.starts).isEqualTo(1)

        s.recognition.hear(RecognitionEvent.Partial("what are we"))
        advanceTimeBy(VoiceCall.END_OF_TURN_MS - 100)
        s.recognition.hear(RecognitionEvent.Partial("what are we making"))
        assertThat(s.call.state.value.heard).isEqualTo("what are we making")
        advanceTimeBy(VoiceCall.END_OF_TURN_MS - 1)
        runCurrent()
        assertThat(s.sent).isEmpty()
        // END_OF_TURN_MS after the last words: sent.
        advanceTimeBy(2)
        runCurrent()
        assertThat(s.sent).containsExactly("what are we making")
        assertThat(s.phase).isEqualTo(CallPhase.Thinking)
        // That session goes (its late results would come back as a new turn) and a fresh one starts.
        assertThat(s.recognition.cancels).isEqualTo(1)
        advanceTimeBy(VoiceCall.RESTART_MS + 1)
        assertThat(s.recognition.starts).isEqualTo(2)

        s.call.reply(CallReply("r1", "Hey you. What are", done = false))
        runCurrent()
        // A short phrase waits a moment for the next one; with none yet, it's read on its own.
        assertThat(s.phase).isEqualTo(CallPhase.Thinking)
        assertThat(s.speech.requests).isEmpty()
        advanceTimeBy(Voices.SHORT_PHRASE_HOLD_MS + 1)
        runCurrent()
        assertThat(s.phase).isEqualTo(CallPhase.Speaking)
        assertThat(s.call.state.value.saying).isEqualTo("Hey you.")
        assertThat(s.speech.synthesized.map { it.second }.distinct()).containsExactly(Voice.M2)
        s.call.reply(CallReply("r1", "Hey you. What are we making today? A game", done = false))
        s.call.reply(CallReply("r1", "Hey you. What are we making today? A game for **Mia**!", done = true))
        runCurrent()
        assertThat(s.said()).containsExactly("Hey you.", "What are we making today?", "A game for Mia!").inOrder()
        // Back to listening once it's all played.
        s.player.drain()
        runCurrent()
        assertThat(s.phase).isEqualTo(CallPhase.Listening)
        assertThat(s.call.state.value.saying).isEmpty()
    }

    @Test fun theReplyFromBeforeTheCallStaysUnsaid() = runTest {
        val s = started()
        s.call.reply(CallReply("old", "Hello there. How are you?", done = true))
        s.call.reply(CallReply("old", "Hello there. How are you? More.", done = true))
        runCurrent()
        assertThat(s.speech.requests).isEmpty()
        assertThat(s.phase).isEqualTo(CallPhase.Listening)
        // Your words with no reply yet, then theirs.
        s.recognition.hear(RecognitionEvent.Final("hi"))
        s.recognition.hear(RecognitionEvent.Ended)
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        assertThat(s.sent).containsExactly("hi")
        s.call.reply(null)
        s.call.reply(CallReply("new", "Hi!", done = true))
        runCurrent()
        assertThat(s.said()).containsExactly("Hi!")
    }

    @Test fun talkingOverThemStopsThemAndTheRestGoesUnsaid() = runTest {
        val s = started()
        s.recognition.hear(RecognitionEvent.Final("tell me a story"))
        s.recognition.hear(RecognitionEvent.Ended)
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        assertThat(s.sent).containsExactly("tell me a story")
        s.call.reply(CallReply("r1", "Once upon a time. There was a cat. It", done = false))
        runCurrent()
        assertThat(s.phase).isEqualTo(CallPhase.Speaking)
        val played = s.player.played.size

        // One word isn't enough to cut them off.
        s.recognition.hear(RecognitionEvent.Partial("wait"))
        assertThat(s.player.stops).isEqualTo(0)
        s.recognition.hear(RecognitionEvent.Partial("wait stop"))
        assertThat(s.player.stops).isEqualTo(1)
        assertThat(s.phase).isEqualTo(CallPhase.Listening)
        assertThat(s.call.state.value.saying).isEmpty()

        // The rest of that reply isn't read, however much more of it comes.
        s.call.reply(CallReply("r1", "Once upon a time. There was a cat. It sat. The end.", done = true))
        runCurrent()
        assertThat(s.player.played.size).isEqualTo(played)
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        assertThat(s.sent).containsExactly("tell me a story", "wait stop").inOrder()
        s.call.reply(CallReply("r2", "Okay, stopping.", done = true))
        runCurrent()
        assertThat(s.said().last()).isEqualTo("Okay, stopping.")
        assertThat(s.recognition.starts).isEqualTo(2)
    }

    @Test fun theirOwnVoiceInTheMicrophoneIsntYou() = runTest {
        val s = started()
        s.recognition.hear(RecognitionEvent.Final("hello"))
        s.recognition.hear(RecognitionEvent.Ended)
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        s.call.reply(CallReply("r1", "What are we making today? Tell me", done = false))
        runCurrent()
        assertThat(s.phase).isEqualTo(CallPhase.Speaking)
        // The speaker leaking into the microphone: their words, not yours.
        s.recognition.hear(RecognitionEvent.Partial("what are we making"))
        s.recognition.hear(RecognitionEvent.Final("are we making today"))
        assertThat(s.player.stops).isEqualTo(0)
        assertThat(s.call.state.value.heard).isEqualTo("hello")
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        assertThat(s.sent).containsExactly("hello")
        // Shortly after they stop, an echo is still theirs; yours is yours.
        s.call.reply(CallReply("r1", "What are we making today? Tell me.", done = true))
        runCurrent()
        s.player.drain()
        advanceTimeBy(500)
        s.recognition.hear(RecognitionEvent.Partial("tell me"))
        assertThat(s.call.state.value.heard).isEqualTo("hello")
        s.recognition.hear(RecognitionEvent.Partial("a robot game"))
        assertThat(s.call.state.value.heard).isEqualTo("a robot game")
    }

    @Test fun sentencesPlayInOrderAndTheNextAreFetchedWhileOnesPlay() = runTest {
        val s = started()
        s.recognition.hear(RecognitionEvent.Final("go"))
        s.recognition.hear(RecognitionEvent.Ended)
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        val slow = CompletableDeferred<Unit>()
        s.speech.gates["First one is slow."] = slow
        s.call.reply(CallReply("r1", "First one is slow. Second", done = false))
        s.call.reply(CallReply("r1", "First one is slow. Second one is quick. Third", done = false))
        runCurrent()
        // The second batch waits for the first: nothing out of order.
        assertThat(s.speech.requests).containsExactly("First one is slow.")
        assertThat(s.player.played).isEmpty()
        assertThat(s.phase).isEqualTo(CallPhase.Thinking)
        slow.complete(Unit)
        runCurrent()
        assertThat(s.speech.requests).containsExactly("First one is slow.", "Second one is quick.").inOrder()
        // The first is still playing when the second is fetched and queued behind it, a beat after it.
        assertThat(s.player.busy).isTrue()
        val beat = (0.375 * Voices.SAMPLE_RATE).toInt()
        assertThat(s.player.pieces[1].size).isEqualTo(beat + 1)
        assertThat(s.player.pieces[1].take(beat).all { it == 0f }).isTrue()
        s.call.reply(CallReply("r1", "First one is slow. Second one is quick. Third one too.", done = true))
        runCurrent()
        assertThat(s.said()).containsExactly("First one is slow.", "Second one is quick.", "Third one too.").inOrder()
        assertThat(s.phase).isEqualTo(CallPhase.Speaking)
        // The caption is the sentence playing, not the last one made.
        assertThat(s.call.state.value.saying).isEqualTo("First one is slow.")
        s.player.next()
        runCurrent()
        assertThat(s.call.state.value.saying).isEqualTo("Second one is quick.")
        s.player.drain()
        runCurrent()
        assertThat(s.phase).isEqualTo(CallPhase.Listening)
    }

    @Test fun mutedItDoesntListen() = runTest {
        val s = started()
        val old = s.recognition.listener!!
        s.call.setMuted(true)
        assertThat(s.recognition.cancels).isEqualTo(1)
        assertThat(s.call.state.value.muted).isTrue()
        // A late result from before muting is ignored, and nothing restarts while muted.
        old(RecognitionEvent.Final("ignored words"))
        old(RecognitionEvent.Ended)
        advanceTimeBy(5_000)
        assertThat(s.sent).isEmpty()
        assertThat(s.recognition.starts).isEqualTo(1)
        s.call.setMuted(false)
        assertThat(s.recognition.starts).isEqualTo(2)
    }

    @Test fun anUtteranceThatEndsIsSentAfterThePauseAndListeningGoesOn() = runTest {
        val s = started()
        s.recognition.hear(RecognitionEvent.Partial("good"))
        s.recognition.hear(RecognitionEvent.Final("good morning"))
        s.recognition.hear(RecognitionEvent.Ended)
        runCurrent()
        // The recognizer ending its session isn't the end of your turn: the pause after your words is.
        assertThat(s.sent).isEmpty()
        advanceTimeBy(VoiceCall.RESTART_MS + 1)
        assertThat(s.recognition.starts).isEqualTo(2)
        advanceTimeBy(VoiceCall.END_OF_TURN_MS)
        assertThat(s.sent).containsExactly("good morning")
        // The session that started after your words keeps listening.
        assertThat(s.recognition.cancels).isEqualTo(0)
        // Silence ends a session too: it just starts again.
        s.recognition.hear(RecognitionEvent.Ended)
        advanceTimeBy(VoiceCall.RESTART_MS + 1)
        assertThat(s.recognition.starts).isEqualTo(3)
        assertThat(s.sent).hasSize(1)
    }

    @Test fun aSessionThatEndsMidThoughtCarriesItsWordsIntoTheNext() = runTest {
        val s = started()
        s.recognition.hear(RecognitionEvent.Partial("remind me to call"))
        s.recognition.hear(RecognitionEvent.Ended)
        advanceTimeBy(VoiceCall.RESTART_MS + 1)
        assertThat(s.recognition.starts).isEqualTo(2)
        s.recognition.hear(RecognitionEvent.Partial("my sister"))
        advanceTimeBy(VoiceCall.END_OF_TURN_MS - 1)
        assertThat(s.sent).isEmpty()
        assertThat(s.call.state.value.heard).isEqualTo("remind me to call my sister")
        advanceTimeBy(2)
        assertThat(s.sent).containsExactly("remind me to call my sister")
    }

    @Test fun wordsThatTrailOffWaitLonger() = runTest {
        val s = started()
        s.recognition.hear(RecognitionEvent.Partial("can you check the"))
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 100)
        assertThat(s.sent).isEmpty()
        s.recognition.hear(RecognitionEvent.Partial("can you check the weather"))
        advanceTimeBy(VoiceCall.END_OF_TURN_MS - 1)
        assertThat(s.sent).isEmpty()
        advanceTimeBy(2)
        assertThat(s.sent).containsExactly("can you check the weather")
        // A fresh session for the next turn.
        assertThat(s.recognition.cancels).isEqualTo(1)
        advanceTimeBy(VoiceCall.RESTART_MS + 1)
        // Recognition settling on the same words isn't new words: the pause keeps counting from the last one.
        s.recognition.hear(RecognitionEvent.Partial("and then"))
        advanceTimeBy(VoiceCall.TRAILING_END_OF_TURN_MS - 500)
        s.recognition.hear(RecognitionEvent.Final("and then"))
        advanceTimeBy(501)
        assertThat(s.sent).containsExactly("can you check the weather", "and then").inOrder()
    }

    @Test fun aShortPhraseIsReadWithTheNext() = runTest {
        val s = started()
        s.recognition.hear(RecognitionEvent.Final("hello"))
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        s.call.reply(CallReply("r1", "Got it. ", done = false))
        runCurrent()
        assertThat(s.speech.requests).isEmpty()
        s.call.reply(CallReply("r1", "Got it. Here's what I found in the docs. It", done = false))
        runCurrent()
        assertThat(s.speech.requests).containsExactly("Got it. Here's what I found in the docs.")
    }

    @Test fun whileTheVoiceLoads() = runTest {
        val s = Setup(this)
        val gate = CompletableDeferred<Unit>()
        val speech = object : Speech by s.speech {
            override suspend fun load(onProgress: (Float) -> Unit) {
                onProgress(0.25f)
                gate.await()
            }
        }
        val call = VoiceCall(Voice.F2, { s.sent += it }, s.recognition, speech, s.player, backgroundScope) { testScheduler.currentTime }
        call.start()
        runCurrent()
        assertThat(call.state.value.phase).isEqualTo(CallPhase.Starting)
        assertThat(call.state.value.downloading).isEqualTo(0.25f)
        // It already hears you.
        s.recognition.hear(RecognitionEvent.Final("hello"))
        s.recognition.hear(RecognitionEvent.Ended)
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        assertThat(s.sent).containsExactly("hello")
        assertThat(call.state.value.phase).isEqualTo(CallPhase.Starting)
        gate.complete(Unit)
        runCurrent()
        assertThat(call.state.value.downloading).isNull()
        assertThat(call.state.value.phase).isEqualTo(CallPhase.Thinking)
    }

    @Test fun aVoiceThatCantLoadEndsTheCall() = runTest {
        val s = Setup(this)
        s.speech.loadError = VoiceException("Sign in again to use calls.", 401)
        s.call.start()
        runCurrent()
        assertThat(s.phase).isEqualTo(CallPhase.Failed)
        assertThat(s.call.state.value.error).isEqualTo("Sign in again to use calls.")
        assertThat(s.recognition.closed).isTrue()
    }

    @Test fun phonemesThatFailSayWhyAndTheCallGoesOn() = runTest {
        val s = started()
        s.recognition.hear(RecognitionEvent.Final("hi"))
        s.recognition.hear(RecognitionEvent.Ended)
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        val failing = CompletableDeferred<Unit>().apply { completeExceptionally(VoiceException("Their voice isn't available right now.", 500)) }
        s.speech.gates["Hello."] = failing
        s.call.reply(CallReply("r1", "Hello.", done = true))
        runCurrent()
        assertThat(s.call.state.value.error).isEqualTo("Their voice isn't available right now.")
        assertThat(s.phase).isEqualTo(CallPhase.Listening)
    }

    @Test fun endingStopsEverything() = runTest {
        val s = started()
        s.recognition.hear(RecognitionEvent.Final("hi"))
        s.recognition.hear(RecognitionEvent.Ended)
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1)
        s.call.reply(CallReply("r1", "One. Two", done = false))
        runCurrent()
        s.call.end()
        assertThat(s.phase).isEqualTo(CallPhase.Ended)
        assertThat(s.player.closed).isTrue()
        assertThat(s.recognition.closed).isTrue()
        assertThat(s.call.level()).isEqualTo(0f)
        val played = s.player.played.size
        s.call.reply(CallReply("r1", "One. Two. Three.", done = true))
        advanceTimeBy(5_000)
        assertThat(s.player.played.size).isEqualTo(played)
        assertThat(s.phase).isEqualTo(CallPhase.Ended)
    }

    @Test fun theStatusLine() {
        assertThat(CallSnapshot(downloading = 0.426f).status).isEqualTo("Getting their voice ready… 43%")
        assertThat(CallSnapshot().status).isEqualTo("Getting their voice ready…")
        assertThat(CallSnapshot(phase = CallPhase.Listening).status).isEqualTo("Listening")
        assertThat(CallSnapshot(phase = CallPhase.Thinking, muted = true).status).isEqualTo("Muted")
        assertThat(CallSnapshot(phase = CallPhase.Speaking).status).isEqualTo("Speaking")
        assertThat(CallSnapshot(phase = CallPhase.Failed, muted = true).status).isEqualTo("Call ended")
    }

    @Test fun tryingAVoiceSaysTheLineAndWaitsForIt() = runTest {
        val speech = FakeSpeech()
        val player = FakePlayer()
        val progress = mutableListOf<Float>()
        val saying = backgroundScope.launch { sayOnce(speech, player, "Hey you. What are we making today?", Voice.F2) { progress += it } }
        runCurrent()
        assertThat(speech.synthesized.map { it.first }).containsExactly("Hey you.", "What are we making today?").inOrder()
        assertThat(speech.synthesized.map { it.second }.toSet()).containsExactly(Voice.F2)
        assertThat(progress).containsExactly(0.5f)
        assertThat(saying.isActive).isTrue()
        player.drain()
        runCurrent()
        assertThat(saying.isCompleted).isTrue()
        assertThat(player.closed).isTrue()
        // Cut short: it stops at once.
        val again = FakePlayer()
        val cut = backgroundScope.launch { sayOnce(speech, again, "Hi.", Voice.M2) }
        runCurrent()
        cut.cancel()
        runCurrent()
        assertThat(again.stops).isEqualTo(1)
        assertThat(again.closed).isTrue()
    }

    @Test fun pushToTalkSendNowAndInterruptAbortServer() = runTest {
        val recognition = FakeRecognition()
        val speech = FakeSpeech()
        val player = FakePlayer()
        val sent = mutableListOf<String>()
        var interrupts = 0
        val call = VoiceCall(
            voice = Voice.F2,
            send = { sent += it },
            recognition = recognition,
            speech = speech,
            player = player,
            scope = backgroundScope,
            onInterrupt = { interrupts++ },
        ) { testScheduler.currentTime }
        call.start()
        runCurrent()

        // sendNow flushes immediately without waiting for END_OF_TURN_MS.
        recognition.hear(RecognitionEvent.Level(0.6f))
        assertThat(call.state.value.micLevel).isWithin(0.01f).of(0.6f)
        recognition.hear(RecognitionEvent.Partial("quick check"))
        assertThat(sent).isEmpty()
        call.sendNow()
        runCurrent()
        assertThat(sent).containsExactly("quick check")
        assertThat(call.state.value.turns.last().role).isEqualTo(CallTurn.Role.User)

        // interrupt silences audio AND triggers onInterrupt to abort the server run.
        call.reply(CallReply("r1", "Checking now. Here is more", done = false))
        advanceTimeBy(Voices.SHORT_PHRASE_HOLD_MS + 1)
        runCurrent()
        assertThat(call.state.value.phase).isEqualTo(CallPhase.Speaking)
        call.interrupt()
        runCurrent()
        assertThat(call.state.value.phase).isEqualTo(CallPhase.Listening)
        assertThat(player.stops).isEqualTo(1)
        assertThat(interrupts).isEqualTo(1)

        // Push-to-talk holds until release, then sends at 0ms.
        call.setPushToTalk(true)
        assertThat(call.state.value.pushToTalk).isTrue()
        call.beginHold()
        assertThat(call.state.value.holding).isTrue()
        recognition.hear(RecognitionEvent.Partial("send on release"))
        advanceTimeBy(VoiceCall.END_OF_TURN_MS + 1000)
        runCurrent()
        assertThat(sent).containsExactly("quick check")
        call.endHold()
        runCurrent()
        assertThat(call.state.value.holding).isFalse()
        assertThat(sent).containsExactly("quick check", "send on release").inOrder()
        call.end()
    }
}
