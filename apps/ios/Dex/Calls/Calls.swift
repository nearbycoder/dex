import DexCore
import DexVoice
import Foundation
import Observation

/// Who you're on a voice call with: a sidekick, an agent, or Dex in a regular chat.
struct CallTarget: Sendable, Hashable {
    enum Kind: Sendable, Hashable {
        case character(CharacterProfile)
        case agent(AgentProfile)
        case chat(title: String)
    }

    let kind: Kind
    let name: String
    let color: String
    let voice: Voice
    let voiceLabel: String
    let voiceUpdatedAt: Double?
    let language: ReverbLanguage?

    static func character(_ character: CharacterProfile, state: DexState?) -> CallTarget {
        let voice = character.callVoice(knownCustomIds: state?.customVoiceIds)
        let custom = state?.voice(voice.rawValue)
        return CallTarget(
            kind: .character(character),
            name: character.name,
            color: character.color,
            voice: voice,
            voiceLabel: custom?.name ?? voice.label,
            voiceUpdatedAt: custom?.updatedAt,
            language: custom?.language ?? voice.presetInfo?.language
        )
    }

    static func agent(_ agent: AgentProfile, state: DexState?) -> CallTarget {
        let voice = agent.callVoice(defaultVoice: state?.settings.defaultVoice, knownCustomIds: state?.customVoiceIds)
        let custom = state?.voice(voice.rawValue)
        return CallTarget(
            kind: .agent(agent),
            name: agent.name,
            color: agent.color,
            voice: voice,
            voiceLabel: custom?.name ?? voice.label,
            voiceUpdatedAt: custom?.updatedAt,
            language: custom?.language ?? voice.presetInfo?.language
        )
    }

    static func chat(_ session: SessionMeta, state: DexState?) -> CallTarget {
        let voice = Voice.of(id: session.id, voice: state?.settings.defaultVoice, knownCustomIds: state?.customVoiceIds)
        let custom = state?.voice(voice.rawValue)
        return CallTarget(
            kind: .chat(title: session.title),
            name: "Dex",
            color: "emerald",
            voice: voice,
            voiceLabel: custom?.name ?? voice.label,
            voiceUpdatedAt: custom?.updatedAt,
            language: custom?.language ?? voice.presetInfo?.language
        )
    }
}

/// Where calls and Voice Cloning get their ear, Reverb-TTS voice engine, Whisper transcriber, and speaker.
/// Keeps loaded ExecuTorch models alive between calls and previews.
enum Calls {
    private static var reverbEngines: [String: ReverbSynthesizer] = [:]
    private static var whisperEngines: [String: WhisperTranscriber] = [:]

    private static let mockSynthesizer = MockSynthesizer(delay: .milliseconds(LaunchOptions.current.fastReplies ? 40 : 120), download: true)
    private static let mockStudio = MockVoiceStudio()

    private static func serverKey(for client: DexClient) -> (key: String, server: VoiceServer) {
        let url = client.server ?? URL(string: "https://localhost")!
        let token = client.credentials?.token
        return ("\(url.absoluteString) \(token ?? "")", VoiceServer(server: url, token: token))
    }

    private static func reverb(for client: DexClient) -> ReverbSynthesizer {
        let (key, server) = serverKey(for: client)
        if let existing = reverbEngines[key] { return existing }
        let engine = ReverbSynthesizer(server: server)
        reverbEngines = [key: engine]
        return engine
    }

    static func synthesizer(for client: DexClient) -> VoiceSynthesizing {
        if LaunchOptions.current.mock { return mockSynthesizer }
        return reverb(for: client)
    }

    static func cloner(for client: DexClient) -> VoiceCloning {
        if LaunchOptions.current.mock { return mockStudio }
        return reverb(for: client)
    }

    static func transcriber(for client: DexClient) -> VoiceTranscribing {
        if LaunchOptions.current.mock { return mockStudio }
        let (key, server) = serverKey(for: client)
        if let existing = whisperEngines[key] { return existing }
        let engine = WhisperTranscriber(server: server)
        whisperEngines = [key: engine]
        return engine
    }

    /// Releases loaded Reverb TTS models to keep peak memory low before running Whisper or voice cloning.
    static func unloadReverb() async {
        for engine in reverbEngines.values {
            await engine.unload()
        }
    }

    /// Releases loaded Whisper models when leaving the Clone Voice sheet or starting voice encoding.
    static func unloadWhisper() async {
        for engine in whisperEngines.values {
            await engine.unload()
        }
    }

    /// Releases all cached ExecuTorch models (called before heavy voice encoding and on memory warnings).
    static func unloadAll() async {
        await unloadReverb()
        await unloadWhisper()
    }

    /// Silently loads Reverb TTS weights & active voice in the background ONLY if models are already on disk
    /// (zero unrequested network download), so tapping Call connects near-instantly.
    static func prewarmIfCached(target: CallTarget, client: DexClient) {
        guard !LaunchOptions.current.mock else { return }
        let engine = reverb(for: client)
        let voice = target.voice
        let updatedAt = target.voiceUpdatedAt
        Task.detached(priority: .utility) {
            await engine.prewarmIfCached(voice: voice, updatedAt: updatedAt)
        }
    }

    /// Starts a voice call with a sidekick, agent, or chat: what you say goes to the conversation marked as spoken.
    static func start(target: CallTarget, feed: ChatFeed, client: DexClient) -> VoiceCall {
        let listener: SpeechListening
        let player: VoicePlaying
        if LaunchOptions.current.mock {
            listener = MockListener(script: LaunchOptions.current.callScript)
            player = MockPlayer()
        } else {
            let audio = CallAudio(listens: true)
            listener = SpeechRecognizer(audio: audio)
            player = EnginePlayer(audio: audio)
        }
        let call = VoiceCall(
            voice: target.voice,
            voiceUpdatedAt: target.voiceUpdatedAt,
            language: target.language,
            listener: listener,
            synthesizer: synthesizer(for: client),
            player: player,
            onInterrupt: { [weak feed] in
                await MainActor.run {
                    Task { try? await feed?.abort() }
                }
            }
        ) { [weak feed] text in
            try await feed?.send(text, spoken: true)
        }
        Task { await call.start() }
        return call
    }

    static func start(with character: CharacterProfile, feed: ChatFeed, client: DexClient) -> VoiceCall {
        start(target: .character(character, state: client.state), feed: feed, client: client)
    }
}

/// Says one line in a voice, for trying voices out (sidekick, agent, settings): tracks which voice is speaking,
/// on-demand model download progress, and any error.
@MainActor
@Observable
final class VoicePreview {
    private(set) var speaking: Voice?
    private(set) var progress: Double?
    private(set) var error: String?
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var player: VoicePlaying?
    @ObservationIgnored private var activePieces = 0
    @ObservationIgnored private var streamDone = false

    func play(_ line: String, in voice: Voice, client: DexClient) {
        stop()
        error = nil
        speaking = voice
        activePieces = 0
        streamDone = false
        let synthesizer = Calls.synthesizer(for: client)
        let custom = client.state?.voice(voice.rawValue)
        let language = custom?.language ?? voice.presetInfo?.language
        let updatedAt = custom?.updatedAt
        let player: VoicePlaying = LaunchOptions.current.mock ? MockPlayer() : EnginePlayer(audio: CallAudio(listens: false))
        self.player = player
        task = Task { [weak self] in
            do {
                try await synthesizer.prepare(voice: voice, updatedAt: updatedAt) { [weak self] fraction in
                    Task { @MainActor [weak self] in
                        if self?.speaking == voice, self?.task != nil {
                            self?.progress = fraction < 1 ? fraction : nil
                        }
                    }
                }
                self?.progress = nil
                try await synthesizer.synthesizeStream(line, voice: voice, language: language, updatedAt: updatedAt) { [weak self] chunk in
                    await MainActor.run { [weak self] in
                        guard !Task.isCancelled, let self, self.speaking == voice, let activePlayer = self.player else { return }
                        self.activePieces += 1
                        activePlayer.play(chunk) { [weak self] in
                            guard let self, self.speaking == voice else { return }
                            self.activePieces -= 1
                            if self.activePieces <= 0 && self.streamDone { self.finished(voice) }
                        }
                    }
                }
                guard !Task.isCancelled, let self, self.speaking == voice else { return }
                self.streamDone = true
                if self.activePieces <= 0 {
                    self.finished(voice)
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.error = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                self?.finished(voice)
            }
        }
    }

    private func finished(_ voice: Voice) {
        guard speaking == voice else { return }
        stop()
    }

    func stop() {
        task?.cancel()
        task = nil
        player?.close()
        player = nil
        speaking = nil
        progress = nil
        activePieces = 0
        streamDone = false
    }
}
