@preconcurrency import AVFoundation
import DexCore
import os
@preconcurrency import Speech

/// The app's audio session outside calls: playback, so what you play (a video or audio file in a chat) is heard with the
/// Ring/Silent switch on silent, as in any media app. iOS's default (solo ambient) follows the switch. Setting the
/// category doesn't start the session or stop other apps' sound; that happens when something plays.
enum AppAudio {
    nonisolated static let log = Logger(subsystem: "dev.trydex.Dex", category: "audio")

    nonisolated static func useDefault() {
        do { try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default) } catch { log.error("Couldn't set the audio session's category: \(error)") }
    }
}

/// One call's audio: an AVAudioEngine that hears the microphone (for speech recognition) and plays the sidekick's voice
/// on the same engine, so voice processing cancels their voice out of the microphone (talking over them works on the
/// speaker). A voice preview uses it without the microphone. Not on the main actor: the engine's taps and callbacks
/// run on its own threads.
nonisolated final class CallAudio: @unchecked Sendable {
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    /// The model's audio: 24 kHz mono.
    let format = AVAudioFormat(standardFormatWithSampleRate: Double(VoiceText.sampleRate), channels: 1)!
    /// Whether it hears the microphone (a call) or only plays (a preview).
    let listens: Bool
    private var running = false

    /// Where the microphone's audio goes (the current recognition request), from the audio thread.
    let microphone = OSAllocatedUnfairLock<SFSpeechAudioBufferRecognitionRequest?>(initialState: nil)
    /// How loud the voice is right now, 0 to 1, measured as it plays.
    let loudness = OSAllocatedUnfairLock<Double>(initialState: 0)
    /// How loud your microphone is right now, 0 to 1, measured from the live input tap.
    let micLoudness = OSAllocatedUnfairLock<Double>(initialState: 0)

    init(listens: Bool) {
        self.listens = listens
    }

    /// Sets up the audio session and starts the engine (once).
    func start() throws {
        guard !running else { return }
        let session = AVAudioSession.sharedInstance()
        if listens {
            // Voice chat: echo cancellation and gain control; the loudspeaker rather than the earpiece.
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
        } else {
            try session.setCategory(.playback, mode: .spokenAudio)
        }
        try session.setActive(true)
        if listens {
            // Takes the speaker's sound out of the microphone's (the simulator may not have it). Before the graph is
            // built: it changes both of the engine's I/O nodes, and their formats with them.
            try? engine.inputNode.setVoiceProcessingEnabled(true)
        }
        engine.attach(player)
        var playerTapped = false
        var inputTapped = false
        do {
            engine.connect(player, to: engine.mainMixerNode, format: format)
            let loudness = loudness
            player.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in
                guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
                var sum: Float = 0
                for index in 0..<Int(buffer.frameLength) { sum += samples[index] * samples[index] }
                let level = min(1, Double((sum / Float(buffer.frameLength)).squareRoot()) * 4)
                loudness.withLock { $0 = level }
            }
            playerTapped = true
            if listens {
                let input = engine.inputNode
                let microphone = microphone
                let micLoudness = micLoudness
                let format = input.outputFormat(forBus: 0)
                guard format.sampleRate > 0, format.channelCount > 0 else { throw VoiceError("No microphone was found.") }
                input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                    microphone.withLock { $0?.append(buffer) }
                    if let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 {
                        var sum: Float = 0
                        for index in 0..<Int(buffer.frameLength) { sum += samples[index] * samples[index] }
                        let level = min(1, Double((sum / Float(buffer.frameLength)).squareRoot()) * 5)
                        micLoudness.withLock { $0 = level }
                    }
                }
                inputTapped = true
            }
            engine.prepare()
            try engine.start()
            running = true
        } catch {
            // Undo partial engine setup so a later retry doesn't crash on duplicate taps or attachments.
            if playerTapped { player.removeTap(onBus: 0) }
            if inputTapped { engine.inputNode.removeTap(onBus: 0) }
            engine.detach(player)
            engine.stop()
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            AppAudio.useDefault()
            throw error
        }
    }

    /// Plays a piece after what's queued; `heard` runs (on the engine's thread) once it has played.
    func schedule(_ samples: [Float], heard: @escaping @Sendable () -> Void) throws {
        guard !samples.isEmpty else { return heard() }
        try start()
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)) else { return heard() }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { source in
            if let base = source.baseAddress { buffer.floatChannelData?[0].update(from: base, count: samples.count) }
        }
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { _ in heard() }
        if !player.isPlaying { player.play() }
    }

    func silence() {
        player.stop()
        loudness.withLock { $0 = 0 }
    }

    func stop() {
        guard running else { return }
        running = false
        player.stop()
        player.removeTap(onBus: 0)
        if listens { engine.inputNode.removeTap(onBus: 0) }
        engine.stop()
        microphone.withLock { $0 = nil }
        loudness.withLock { $0 = 0 }
        micLoudness.withLock { $0 = 0 }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        // Back to the app's own category: a call's (voice chat) would otherwise stay for videos played after it.
        AppAudio.useDefault()
    }
}

/// The voice played on a call's engine, piece after piece with no gap between them.
final class EnginePlayer: VoicePlaying {
    private let audio: CallAudio
    /// Bumped by `stop()`: pieces from before don't report being heard.
    private var epoch = 0

    init(audio: CallAudio) {
        self.audio = audio
    }

    func play(_ samples: [Float], finished: @escaping @MainActor () -> Void) {
        let epoch = epoch
        let heard: @Sendable () -> Void = { [weak self] in
            Task { @MainActor in
                guard let self, self.epoch == epoch else { return }
                finished()
            }
        }
        do { try audio.schedule(samples, heard: heard) } catch {
            AppAudio.log.error("Couldn't play the voice: \(error)")
            finished()
        }
    }

    func stop() {
        epoch += 1
        audio.silence()
    }

    var level: Double { audio.loudness.withLock { $0 } }

    func close() {
        stop()
        audio.stop()
    }
}

/// The device's speech recognition (en-US, on the device when it can be), on the call's microphone. Each session is
/// one recognition task with partial results; it ends on its own after a long silence or recognition's time limit.
final class SpeechRecognizer: SpeechListening {
    private let audio: CallAudio
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var task: SFSpeechRecognitionTask?
    /// Bumped by every start and stop: a session that's been replaced is ignored.
    private var session = 0
    /// The current session's whole transcript (recognition may start its own over after a pause).
    private var transcript = SpeechTranscript()
    /// Speech recognition and the microphone were allowed (once allowed, iOS ends the app if that's taken back).
    private static var allowed = false

    init(audio: CallAudio) {
        self.audio = audio
    }

    func start(_ events: @escaping @MainActor (ListeningEvent) -> Void) {
        session += 1
        let current = session
        // Once allowed, a new session starts right away: the microphone's next buffer goes to it, so the words said
        // while one session hands over to the next aren't lost.
        if Self.allowed { return ready(session: current, events: events) }
        Task {
            if let problem = await Self.permission() { return events(.failed(problem)) }
            Self.allowed = true
            guard session == current else { return }
            ready(session: current, events: events)
        }
    }

    private func ready(session current: Int, events: @escaping @MainActor (ListeningEvent) -> Void) {
        guard let recognizer, recognizer.isAvailable else { return events(.failed("Speech recognition isn't available right now.")) }
        do { try audio.start() } catch { return events(.failed("No microphone was found.")) }
        begin(recognizer, session: current, events: events)
    }

    private func begin(_ recognizer: SFSpeechRecognizer, session current: Int, events: @escaping @MainActor (ListeningEvent) -> Void) {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        request.addsPunctuation = true
        request.taskHint = .dictation
        transcript = SpeechTranscript()
        audio.microphone.withLock { $0 = request }
        task = Self.recognize(request, with: recognizer) { [weak self] text, isFinal, segmentEnded, over in
            guard let self, self.session == current else { return }
            if let text, !text.isEmpty { events(.heard(self.transcript.update(text, segmentEnded: segmentEnded), isFinal: isFinal)) }
            guard over, self.session == current else { return }
            self.finish()
            events(.ended)
        }
    }

    /// Starts a task whose results come to `update` on the main actor (the recognizer calls back on its own queue):
    /// the text, whether it's final, whether it ended an utterance (it carries speech metadata), and whether it's over.
    nonisolated private static func recognize(_ request: SFSpeechAudioBufferRecognitionRequest, with recognizer: SFSpeechRecognizer,
                                              update: @escaping @MainActor (String?, Bool, Bool, Bool) -> Void) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let segmentEnded = result?.speechRecognitionMetadata != nil
            let over = error != nil || isFinal
            Task { @MainActor in update(text, isFinal, segmentEnded, over) }
        }
    }

    func stop() {
        session += 1
        finish()
    }

    var level: Double { audio.micLoudness.withLock { $0 } }

    private func finish() {
        audio.microphone.withLock { request in
            request?.endAudio()
            request = nil
        }
        task?.cancel()
        task = nil
    }

    /// Asks for the microphone and speech recognition (once); what's missing, if anything.
    static func permission() async -> String? {
        let speech = await speechAuthorization()
        guard speech == .authorized else { return "Dex needs speech recognition for calls. Allow it in Settings → Dex." }
        guard await AVAudioApplication.requestRecordPermission() else { return "Dex needs the microphone for calls. Allow it in Settings → Dex." }
        return nil
    }

    nonisolated private static func speechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
    }
}

/// Fast on-device voice dictation straight into the chat composer: streams live words with real-time mic loudness.
@MainActor
@Observable
final class ComposerDictation {
    private(set) var active = false
    private(set) var level: Double = 0
    private(set) var error: String?

    @ObservationIgnored private var audio: CallAudio?
    @ObservationIgnored private var recognizer: SpeechRecognizer?
    @ObservationIgnored private var meterTask: Task<Void, Never>?
    @ObservationIgnored private var prefix = ""
    @ObservationIgnored private var committed = ""
    @ObservationIgnored private var interim = ""

    func toggle(currentText: String, onText: @escaping @MainActor (String) -> Void) {
        if active {
            stop()
            return
        }
        error = nil
        prefix = currentText.trimmingCharacters(in: .whitespacesAndNewlines)
        committed = ""
        interim = ""
        active = true
        let callAudio = CallAudio(listens: true)
        let rec = SpeechRecognizer(audio: callAudio)
        audio = callAudio
        recognizer = rec
        rec.start { [weak self] event in
            guard let self, self.active else { return }
            switch event {
            case .heard(let spoken, let isFinal):
                if isFinal {
                    self.committed = [self.committed, spoken].filter { !$0.isEmpty }.joined(separator: " ")
                    self.interim = ""
                } else {
                    self.interim = spoken.trimmingCharacters(in: .whitespaces)
                }
                let combined = [self.prefix, self.committed, self.interim]
                    .filter { !$0.isEmpty }
                    .joined(separator: " ")
                onText(combined)
            case .ended:
                if self.active {
                    self.stop()
                }
            case .failed(let message):
                self.error = message
                self.stop()
            }
        }
        meterTask = Task { [weak self] in
            while let self, self.active, !Task.isCancelled {
                self.level = callAudio.micLoudness.withLock { $0 }
                try? await Task.sleep(for: .milliseconds(50))
            }
        }
    }

    func stop() {
        meterTask?.cancel()
        meterTask = nil
        recognizer?.stop()
        recognizer = nil
        audio?.stop()
        audio = nil
        active = false
        level = 0
    }
}
