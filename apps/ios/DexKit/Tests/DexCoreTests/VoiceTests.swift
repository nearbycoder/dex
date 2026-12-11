import CryptoKit
import Foundation
import Testing
@testable import DexCore
import DexVoice

/// A fixture from Fixtures/Voice.
private func voiceFixture(_ name: String) throws -> Data {
    let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures/Voice"))
    return try Data(contentsOf: url)
}

// MARK: - Text rules & Reverb voice catalog

@Suite struct VoiceTextTests {
    struct Case<Output: Decodable & Sendable>: Decodable, Sendable {
        let input: String
        let output: Output
    }

    /// What a stream said when it took the reply so far `at` UTF-16 units long (its whole length + 1: the rest).
    struct Said: Decodable, Equatable, Sendable, CustomStringConvertible {
        let at: Int
        let said: [String]
        var description: String { "\(at): \(said)" }
    }

    struct Parity: Decodable, Sendable {
        let sentences: [Case<[String]>]
        let finished: [Case<String>]
        let speakable: [Case<String>]
        let pipeline: [Case<[String]>]
        let streams: [Case<[[String]]>]
        /// Replies fed a UTF-16 unit at a time, then the rest.
        let sentenceStreams: [Case<[Said]>]
        let phraseStreams: [Case<[Said]>]
        let voices: [Case<String>]
    }

    /// What a stream says as `reply` arrives a UTF-16 unit at a time (every reply in the fixture stays in the BMP, so
    /// no cut splits a character's surrogates), then once it's over.
    private static func said(_ reply: String, take: (String) -> [String], rest: () -> [String]) -> [Said] {
        let units = Array(reply.utf16)
        var said: [Said] = []
        for end in units.indices {
            let taken = take(String(decoding: units[...end], as: UTF16.self))
            if !taken.isEmpty { said.append(Said(at: end + 1, said: taken)) }
        }
        let last = rest()
        if !last.isEmpty { said.append(Said(at: units.count + 1, said: last)) }
        return said
    }

    let parity: Parity

    init() throws {
        parity = try JSONDecoder().decode(Parity.self, from: voiceFixture("voice-parity"))
    }

    @Test func sentencesMatchTheWeb() {
        for test in parity.sentences { #expect(VoiceText.sentences(test.input) == test.output, "\(test.input.debugDescription)") }
    }

    @Test func finishedMatchesTheWeb() {
        for test in parity.finished { #expect(VoiceText.finished(test.input) == test.output, "\(test.input.debugDescription)") }
    }

    @Test func speakableMatchesTheWeb() {
        for test in parity.speakable { #expect(VoiceText.speakable(test.input) == test.output, "\(test.input.debugDescription)") }
        for test in parity.pipeline { #expect(VoiceText.sentences(VoiceText.speakable(test.input)) == test.output, "\(test.input.debugDescription)") }
    }

    @Test func streamsMatchTheWeb() {
        for test in parity.streams {
            var stream = SentenceStream()
            let words = test.input.split(separator: " ", omittingEmptySubsequences: false)
            var taken = (1...words.count).map { stream.take(words.prefix($0).joined(separator: " ")) }
            taken.append(stream.rest())
            #expect(taken == test.output, "\(test.input.debugDescription)")
        }
    }

    @Test func sentenceStreamsMatchTheWebAUnitAtATime() {
        for test in parity.sentenceStreams {
            var stream = SentenceStream()
            #expect(Self.said(test.input, take: { stream.take($0) }, rest: { stream.rest() }) == test.output, "\(test.input.debugDescription)")
        }
    }

    @Test func phraseStreamsMatchTheWebAUnitAtATime() {
        for test in parity.phraseStreams {
            var stream = VoicePhraseStream()
            #expect(Self.said(test.input, take: { stream.take($0) }, rest: { stream.rest() }) == test.output, "\(test.input.debugDescription)")
        }
    }

    @Test func voicesMatchTheWeb() {
        // Legacy F2/M2 parity table maps 1:1 to Reverb's en_female_narrator / en_male_narrator_1.
        for test in parity.voices {
            let expected = Voice.legacyMap[test.output] ?? test.output
            #expect(Voice.of(id: test.input).rawValue == expected, "\(test.input.debugDescription)")
        }
    }

    /// Opt-in: many random replies from the web property's vocabulary, with what the web makes of each. Write them with
    /// `node apps/ios/tools/voice-parity.mts random <count> <seed> <out.json>` (from the repo root) and run
    /// `VOICE_RANDOM_PARITY=<absolute path of out.json> swift test --filter VoiceTextTests/randomRepliesMatchTheWeb`.
    struct RandomReply: Decodable, Sendable {
        let input: String
        /// The UTF-16 lengths it was cut at as it streamed in.
        let ends: [Int]
        let speakable: String
        let sentences: [String]
        let pipeline: [String]
        let finished: String
        let sentenceStream: [Said]
        let phraseStream: [Said]
    }

    /// What a stream says as `reply` arrives cut at `ends` (UTF-16 lengths), then once it's over.
    private static func said(_ reply: String, at ends: [Int], take: (String) -> [String], rest: () -> [String]) -> [Said] {
        let units = Array(reply.utf16)
        var said: [Said] = []
        for end in ends {
            let taken = take(String(decoding: units.prefix(end), as: UTF16.self))
            if !taken.isEmpty { said.append(Said(at: end, said: taken)) }
        }
        let last = rest()
        if !last.isEmpty { said.append(Said(at: units.count + 1, said: last)) }
        return said
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["VOICE_RANDOM_PARITY"] != nil))
    func randomRepliesMatchTheWeb() throws {
        let path = try #require(ProcessInfo.processInfo.environment["VOICE_RANDOM_PARITY"])
        let replies = try JSONDecoder().decode([RandomReply].self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        #expect(!replies.isEmpty)
        for reply in replies {
            let input = reply.input.debugDescription
            #expect(VoiceText.speakable(reply.input) == reply.speakable, "speakable \(input)")
            #expect(VoiceText.sentences(reply.input) == reply.sentences, "sentences \(input)")
            #expect(VoiceText.sentences(VoiceText.speakable(reply.input)) == reply.pipeline, "pipeline \(input)")
            #expect(VoiceText.finished(reply.input) == reply.finished, "finished \(input)")
            var sentences = SentenceStream()
            #expect(Self.said(reply.input, at: reply.ends, take: { sentences.take($0) }, rest: { sentences.rest() }) == reply.sentenceStream,
                    "sentenceStream \(input)")
            var phrases = VoicePhraseStream()
            #expect(Self.said(reply.input, at: reply.ends, take: { phrases.take($0) }, rest: { phrases.rest() }) == reply.phraseStream,
                    "phraseStream \(input)")
        }
    }

    @Test func reverbVoicesAndLegacyMapping() {
        #expect(Voice.allCases.count == 16)
        #expect(Voice.of(id: "muse-abc123") == .enMaleNarrator1)
        #expect(Voice.of(id: "muse-abc123", voice: "F2") == .enFemaleNarrator)
        #expect(Voice.of(id: "muse-abc123", voice: "M2") == .enMaleNarrator1)
        #expect(Voice.of(id: "muse-abc123", voice: "fr_female_standard") == .frFemaleStandard)
        // Custom voice IDs pass when known (or when no filter set is given).
        #expect(Voice.of(id: "muse-abc123", voice: "custom-josh-1").rawValue == "custom-josh-1")
        #expect(Voice.of(id: "muse-abc123", voice: "custom-josh-1", knownCustomIds: ["custom-josh-1"]).rawValue == "custom-josh-1")
        #expect(Voice.of(id: "muse-abc123", voice: "custom-deleted", knownCustomIds: ["custom-josh-1"]) == .enMaleNarrator1)
        // Unknown ids fall back deterministically.
        #expect(Voice.of(id: "muse-abc123", voice: "X9") == .enMaleNarrator1)
        #expect(CharacterProfile(id: "sage", name: "Sage", sessionId: "s").callVoice == .enFemaleNarrator)
        #expect(CharacterProfile(id: "sage", name: "Sage", voice: "M2", sessionId: "s").callVoice == .enMaleNarrator1)
    }

    @Test func codecBase64RoundTrip() throws {
        let codes: [Int32] = (0..<(8 * 75)).map { Int32(($0 * 13) % 1024) }
        let b64 = VoiceCodec.encodeCodesB64(codes)
        let decoded = try VoiceCodec.decodeCodesB64(b64)
        #expect(decoded == codes)
    }

    @Test func wordsForTheEchoCheck() {
        #expect(VoiceText.words("Hello, World! It's 3 o'clock.") == ["hello", "world", "it's", "3", "o'clock"])
        #expect(VoiceText.words("…?!").isEmpty)
    }

    @Test func phraseStreamAndNormalizationCheck() {
        #expect(!VoiceText.needsNormalization("Hey Josh, that sounds awesome!"))
        #expect(VoiceText.needsNormalization("It costs $49 today."))
        #expect(VoiceText.needsNormalization("Call Dr. Smith at 3 p.m."))
        #expect(VoiceText.needsNormalization("Check the API status."))

        var stream = VoicePhraseStream()
        #expect(stream.take("Hey Josh! ") == ["Hey Josh!"])
        #expect(stream.take("Hey Josh! Ask Dr. ").isEmpty)
        #expect(stream.take("Hey Josh! Ask Dr. Smith today. ") == ["Ask Dr. Smith today."])
        #expect(stream.rest("Hey Josh! Ask Dr. Smith today. Thanks!") == ["Thanks!"])

        // An ordinary sentence with commas is read whole: cutting it at a comma breaks its intonation.
        var clause = VoicePhraseStream()
        #expect(clause.take("Hey Josh, I just checked on that, and").isEmpty)
        #expect(clause.rest("Hey Josh, I just checked on that, and everything is ready.") == ["Hey Josh, I just checked on that, and everything is ready."])

        // Only a long run-on sentence is split, at the first clause pause past `firstClauseMin*`.
        let text = "I looked through the whole repository this morning and went over every one of the failing tests, and the problem turns out to be a stale cache in the build step."
        var runOn = VoicePhraseStream()
        let said = runOn.take(String(text.prefix(120))) + runOn.rest(text)
        #expect(said == [
            "I looked through the whole repository this morning and went over every one of the failing tests,",
            "and the problem turns out to be a stale cache in the build step."
        ])
    }

    @Test func aPauseEndsYourTurnSoonerAfterAFinishedThought() {
        for done in ["what's the weather like tomorrow", "can you help me", "turn the lights on", "Is it ready?", "okay"] {
            #expect(!VoiceText.trailsOff(done), "\(done)")
            #expect(VoiceText.endOfTurnDelay(done) == VoiceText.endOfTurn)
        }
        for going in ["I want to check the", "can you look at my", "it's for the launch and", "so um", "first,", "well...", "because", "what's the weather in", "and then \u{2014}"] {
            #expect(VoiceText.trailsOff(going), "\(going)")
            #expect(VoiceText.endOfTurnDelay(going) == VoiceText.trailingEndOfTurn)
        }
        #expect(VoiceText.endOfTurn >= .seconds(1) && VoiceText.trailingEndOfTurn > VoiceText.endOfTurn)
        for short in ["Got it.", "Sure thing!", "Great question."] { #expect(VoiceText.isShortPhrase(short)) }
        for whole in ["Sure, I can help.", "Let me check on that for you."] { #expect(!VoiceText.isShortPhrase(whole)) }
    }

    @Test func pausesAndEndCutFollowTheChunksLastMark() {
        #expect(ReverbSampler.pauseAfter("All done.") == 0.375)
        #expect(ReverbSampler.pauseAfter("Ready?") == 0.5)
        #expect(ReverbSampler.pauseAfter("First,") == 0.13)
        #expect(ReverbSampler.pauseAfter("Well\u{2026}") == 1)
        #expect(ReverbSampler.pauseAfter("and then \u{2014}") == 0.2)
        for sentence in ["All done.", "Really?", "Wow!", "He said \"stop.\"", "(It works.)"] { #expect(ReverbSampler.endsSentence(sentence), "\(sentence)") }
        for mid in ["high of seventy-two degrees,", "sunny with a", "first:"] { #expect(!ReverbSampler.endsSentence(mid), "\(mid)") }
    }

    @Test func aSessionsTranscriptKeepsWhatCameBeforeRecognitionStartedOver() {
        var transcript = SpeechTranscript()
        #expect(transcript.update("Remind") == "Remind")
        #expect(transcript.update("Remind me to call") == "Remind me to call")
        // Revisions replace the guess.
        #expect(transcript.update("Remind me to call,", segmentEnded: true) == "Remind me to call,")
        // After an utterance ends, recognition may start its transcript over: the words before stay.
        #expect(transcript.update("My") == "Remind me to call, My")
        #expect(transcript.update("My sister tomorrow.") == "Remind me to call, My sister tomorrow.")
        // Or carry on with the whole transcript, which then isn't doubled.
        var whole = SpeechTranscript()
        _ = whole.update("Set a timer", segmentEnded: true)
        #expect(whole.update("Set a timer for ten minutes") == "Set a timer for ten minutes")
        // Without an utterance's end, only a clearly new, shorter guess counts as starting over.
        var heuristic = SpeechTranscript()
        _ = heuristic.update("What is the weather")
        #expect(heuristic.update("What's the weather") == "What's the weather")
        #expect(heuristic.update("In Chicago") == "What's the weather In Chicago")
    }
}

// MARK: - HFTokenizer & ReverbSampler

@Suite struct ReverbCoreTests {
    @Test func tokenizerSupportsPairArrayAndStringMergesAndSpecialTokens() throws {
        // Reverb-style tokenizer (pair-array merges + NFC + special tokens)
        let reverbJson = #"""
        {
          "normalizer": { "type": "NFC" },
          "pre_tokenizer": {
            "type": "Sequence",
            "pretokenizers": [
              { "type": "Split", "pattern": { "Regex": "(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+" }, "behavior": "Isolated", "invert": false },
              { "type": "ByteLevel", "add_prefix_space": false, "trim_offsets": true, "use_regex": false }
            ]
          },
          "added_tokens": [
            { "id": 100, "content": "<|denoise|>", "special": true },
            { "id": 101, "content": "<|text_start|>", "special": true },
            { "id": 102, "content": "<|text_end|>", "special": true }
          ],
          "model": {
            "type": "BPE",
            "vocab": { "h": 0, "i": 1, "hi": 2, "Ġ": 3, "a": 4, "Ġa": 5 },
            "merges": [["h", "i"], ["Ġ", "a"]]
          }
        }
        """#
        let reverbTok = try HFTokenizer(data: Data(reverbJson.utf8))
        let ids = reverbTok.encode("<|denoise|><|text_start|>hi a<|text_end|>")
        #expect(ids == [100, 101, 2, 5, 102])
        #expect(reverbTok.decode(ids, skipSpecialTokens: true) == "hi a")

        // Whisper-style tokenizer (space-separated string merges)
        let whisperJson = #"""
        {
          "normalizer": null,
          "pre_tokenizer": { "type": "ByteLevel", "add_prefix_space": false, "trim_offsets": true, "use_regex": true },
          "added_tokens": [
            { "id": 50257, "content": "<|endoftext|>", "special": true },
            { "id": 50258, "content": "<|startoftranscript|>", "special": true },
            { "id": 50259, "content": "<|en|>", "special": true }
          ],
          "model": {
            "type": "BPE",
            "vocab": { "h": 0, "i": 1, "hi": 2, "Ġ": 3, "t": 4, "Ġt": 5 },
            "merges": ["h i", "Ġ t"]
          }
        }
        """#
        let whisperTok = try HFTokenizer(data: Data(whisperJson.utf8))
        #expect(whisperTok.tokenToId("<|en|>") == 50259)
        #expect(whisperTok.encode("hi t") == [2, 5])
        #expect(whisperTok.decode([50258, 2, 5, 50257], skipSpecialTokens: true) == "hi t")
    }

    @Test func reverbSamplerScheduleAndPass() {
        let schedule = ReverbSampler.commitSchedule(steps: 6)
        #expect(schedule.count == 7)
        #expect(schedule.first == 0.0)
        #expect(abs((schedule.last ?? 0) - 1.0) < 1e-9)
        // Schedule is strictly increasing and warped toward later steps.
        for i in 0..<6 { #expect(schedule[i + 1] > schedule[i]) }
        #expect(schedule[1] < 0.05)

        let frames = 10
        var tokens = [Int64](repeating: VoiceCodec.maskCode, count: 8 * frames)
        let pass = ReverbSampler.StepPass(
            confidence: (0..<(2 * frames)).map { Float($0) * -0.1 },
            prediction: (0..<(2 * frames)).map { Int64($0 % 1024) },
            held: (0..<(2 * frames)).map { Float($0) * -0.2 }
        )
        var rng = ReverbSampler.Mulberry32(seed: 42)
        for step in 0..<6 {
            ReverbSampler.samplePass(tokens: &tokens, frames: frames, pass: pass, step: step, schedule: schedule, rng: &rng)
        }
        // After final step, all coarse slots (codebooks 0-1) are filled (no mask codes remain).
        #expect(tokens.prefix(2 * frames).allSatisfy { $0 != VoiceCodec.maskCode })
        // Fine codebooks 2-7 stay masked until polish.
        #expect(tokens.dropFirst(2 * frames).allSatisfy { $0 == VoiceCodec.maskCode })
    }

    @Test func reverbTextAndAudioUtilities() {
        let prompt = ReverbSampler.buildPrompt(language: .en, referenceTranscript: "Hello world.", text: "How are you?")
        #expect(prompt == "<|denoise|><|lang_start|>en<|lang_end|><|instruct_start|>None<|instruct_end|><|text_start|>Hello world. How are you?<|text_end|>")
        #expect(ReverbSampler.pauseAfter("Hello.") == 0.375)
        #expect(ReverbSampler.pauseAfter("Wait...") == 1.0)
        #expect(ReverbSampler.pauseAfter("Really?\"") == 0.5)

        let est = ReverbSampler.estimateTargetFrames(text: "Hello world", referenceText: "Hello world", referenceFrames: 100)
        #expect(est == 100)

        var loud: [Float] = [0.5, -2, 1]
        ReverbSampler.limitPeak(&loud)
        #expect(abs(loud[1] + 0.99) < 1e-6 && abs(loud[0] - 0.2475) < 1e-6)

        let chunks = ReverbSampler.partitionText("One sentence. Two sentence. Three sentence.", maxDuration: 3.0) { s in
            Double(s.count) * 0.15
        }
        #expect(chunks.count >= 2)
        #expect(chunks.joined(separator: " ") == "One sentence. Two sentence. Three sentence.")
    }
}

// MARK: - Sidekick, Agent, Settings, and Custom Cloned Voice state

@Suite struct CharacterVoiceTests {
    @Test func profilesDecodeTheirVoice() throws {
        let json = """
        {
          "settings": {"defaultVoice": "fr_female_standard"},
          "characters": [
            {"id":"a","name":"A","sessionId":"s1","voice":"M2"},
            {"id":"b","name":"B","sessionId":"s2","voice":null},
            {"id":"c","name":"C","sessionId":"s3"},
            {"id":"d","name":"D","sessionId":"s4","voice":"Z1"},
            {"id":"e","name":"E","sessionId":"s5","voice":"custom-josh-1"}
          ],
          "agents": [
            {"id":"ag1","name":"Coder","voice":"en_male_narrator_2"}
          ],
          "voices": [
            {"id":"custom-josh-1","name":"Josh","language":"en","transcript":"Hi there.","frames":100,"speechFrames":90,"duration":4.0,"createdAt":10,"updatedAt":20}
          ]
        }
        """
        let state = try JSONDecoder.dex.decode(DexState.self, from: Data(json.utf8))
        #expect(state.settings.defaultVoice == "fr_female_standard")
        #expect(state.characters.map(\.voice) == ["en_male_narrator_1", nil, nil, nil, "custom-josh-1"])
        #expect(state.agents.first?.voice == "en_male_narrator_2")
        #expect(state.voices.count == 1 && state.voices[0].id == "custom-josh-1")
        #expect(try JSONDecoder.dex.decode(DexState.self, from: JSONEncoder.dex.encode(state)) == state)
    }

    @Test func savingKeepsTheVoice() throws {
        let character = CharacterProfile(id: "muse", name: "Muse", voice: "en_female_narrator", sessionId: "s1")
        #expect(try JSONValue(encoding: CharacterDraft(character))["voice"] == "en_female_narrator")
        var draft = CharacterDraft(character)
        draft.voice = nil
        #expect(try JSONValue(encoding: draft)["voice"] == .null)
        #expect(try JSONValue(encoding: CharacterDraft.withNotify(character, .off))["voice"] == "en_female_narrator")
    }

    @Test @MainActor func theMockAgentSavesVoicesAndCustomClones() async throws {
        let agent = MockAgent()
        let client = DexClient(credentials: nil, factory: MockTransportFactory(agent: agent), cache: nil)
        client.start()
        defer { client.stop() }
        try await until { client.state != nil && client.isConnected }

        // Save a custom cloned voice
        let codes = [Int32](repeating: 42, count: 8 * 75)
        let savedVoice = try await client.saveVoice(CustomVoiceDraft(
            name: "Josh Studio",
            language: .en,
            transcript: "Testing my cloned voice on Dex.",
            frames: 75,
            speechFrames: 70,
            codesB64: VoiceCodec.encodeCodesB64(codes)
        ))
        #expect(savedVoice.id.hasPrefix("custom-"))
        #expect(client.state?.voices.contains(where: { $0.id == savedVoice.id }) == true)
        let full = try await client.getVoice(savedVoice.id)
        #expect(full?.codesB64 == VoiceCodec.encodeCodesB64(codes))

        // Assign custom voice to Muse
        let muse = try #require(client.state?.characters.first)
        var draft = CharacterDraft(muse)
        draft.voice = savedVoice.id
        #expect(try await client.saveCharacter(draft).voice == savedVoice.id)

        // Left out (an older app): kept.
        var older = try JSONValue(encoding: CharacterDraft(muse))
        older = .object((older.object ?? [:]).filter { $0.key != "voice" })
        let kept: CharacterProfile = try await client.call("saveCharacter", older)
        #expect(kept.voice == savedVoice.id)

        // Delete custom voice -> clears reference from sidekick
        try await client.deleteVoice(savedVoice.id)
        #expect(client.state?.voices.isEmpty == true)
        #expect(client.state?.character(muse.id)?.voice == nil)

        // Cross-sidekick message
        let msgResult = try await client.messageSidekick("Atlas", message: "Check in on the sprint")
        #expect(msgResult["ok"]?.bool == true)
        #expect(msgResult["name"]?.string == "Atlas")
    }

    @Test @MainActor func spokenMessagesSayTheyWere() async throws {
        let agent = MockAgent()
        let client = DexClient(credentials: nil, factory: MockTransportFactory(agent: agent), cache: nil)
        client.start()
        defer { client.stop() }
        try await until { client.state != nil && client.isConnected }
        let muse = try #require(client.state?.characters.first)
        let feed = client.chat(muse.sessionId)
        try await feed.send(" what's up ", spoken: true)
        try await feed.send("typed")
        let sent = agent.calls.filter { $0.method == "sendMessage" }.map(\.args)
        #expect(sent.first == [.string(muse.sessionId), "what's up", .null, ["spoken": true]])
        #expect(sent.last == [.string(muse.sessionId), "typed"])
    }
}

// MARK: - Dex's voice endpoints & on-demand model store

final class StubProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest, Data?) -> (status: Int, headers: [String: String], body: Data)
    nonisolated(unsafe) private static var handlers: [String: Handler] = [:]
    private static let lock = NSLock()

    static func register(_ host: String, _ handler: @escaping Handler) {
        lock.withLock { handlers[host] = handler }
    }

    static var session: URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let handler = Self.lock.withLock { Self.handlers[request.url?.host() ?? ""] }
        guard let handler, let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        var body = request.httpBody
        if body == nil, let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                guard count > 0 else { break }
                data.append(buffer, count: count)
            }
            stream.close()
            body = data
        }
        let answer = handler(request, body)
        let response = HTTPURLResponse(url: url, statusCode: answer.status, httpVersion: "HTTP/1.1", headerFields: answer.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        var offset = 0
        while offset < answer.body.count {
            let end = min(answer.body.count, offset + 100_000)
            client?.urlProtocol(self, didLoad: answer.body.subdata(in: offset..<end))
            offset = end
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0
    func next() -> Int { lock.withLock { value += 1; return value } }
    var count: Int { lock.withLock { value } }
}

final class Fractions: @unchecked Sendable {
    private let lock = NSLock()
    private var list: [Double] = []
    func add(_ value: Double) { lock.withLock { list.append(value) } }
    var values: [Double] { lock.withLock { list } }
}

@Suite struct VoiceServerTests {
    @Test func modelAndVoiceURLsIncludePinnedRevisions() {
        let server = VoiceServer(server: URL(string: "https://dex.example.com")!, token: nil)
        #expect(server.modelURL(.reverbXnnpack8da8w).absoluteString == "https://dex.example.com/api/voice/model/reverb-xnnpack-8da8w.pte?v=v1.0.0")
        #expect(server.modelURL(.reverbCodecDecoderCoreML).absoluteString == "https://dex.example.com/api/voice/model/reverb-codec-decoder-coreml-fp16.pte?v=v1.0.0")
        #expect(server.modelURL(.reverbCodecEncoderXnnpack).absoluteString == "https://dex.example.com/api/voice/model/reverb-codec-encoder-xnnpack-int8.pte?v=v1.0.0")
        #expect(server.modelURL(.whisperBaseCoreML).absoluteString == "https://dex.example.com/api/voice/model/whisper-base-coreml-fp16.pte?v=v0.11.1")
        #expect(server.presetVoiceURL("en_female_narrator").absoluteString == "https://dex.example.com/api/voice/preset/en_female_narrator.json?v=v1.0.0")
        #expect(server.customVoiceURL("custom-1", updatedAt: 12345).absoluteString == "https://dex.example.com/api/voice/custom/custom-1?v=12345")
    }

    @Test func preparesTextWithVerbalisAndFallsBackGracefully() async {
        StubProtocol.register("prepare-ok.test") { request, body in
            guard request.httpMethod == "POST", request.url?.path() == "/api/voice/prepare",
                  request.value(forHTTPHeaderField: "Cookie") == "dex_session=tok",
                  let body, let json = try? JSONDecoder().decode([String: String].self, from: body),
                  json["text"] == "42 cats", json["language"] == "en"
            else { return (400, [:], Data()) }
            return (200, ["Content-Type": "application/json"], Data(#"{"text":"forty-two cats","language":"en"}"#.utf8))
        }
        let okServer = VoiceServer(server: URL(string: "https://prepare-ok.test")!, token: "tok", session: StubProtocol.session)
        #expect(await okServer.prepareText("42 cats", language: .en) == "forty-two cats")

        StubProtocol.register("prepare-down.test") { _, _ in (500, [:], Data()) }
        let downServer = VoiceServer(server: URL(string: "https://prepare-down.test")!, token: "tok", session: StubProtocol.session)
        #expect(await downServer.prepareText("42 cats", language: .en) == "42 cats")
    }

    @Test func downloadsBundleOnDemandAndCachesFiles() async throws {
        let modelA = Data((0..<260_000).map { UInt8($0 % 251) })
        let modelB = Data((0..<12_000).map { UInt8(($0 * 7) % 251) })
        let downloads = Counter()
        StubProtocol.register("bundle.test") { request, _ in
            guard request.value(forHTTPHeaderField: "Cookie") == "dex_session=tok" else { return (401, [:], Data()) }
            _ = downloads.next()
            if request.url?.path() == "/api/voice/model/reverb-tokenizer.json" {
                return (200, ["Content-Length": "\(modelB.count)"], modelB)
            }
            if request.url?.path() == "/api/voice/model/whisper-tokenizer.json" {
                return (200, ["Content-Length": "\(modelA.count)"], modelA)
            }
            return (404, [:], Data())
        }
        let directory = FileManager.default.temporaryDirectory.appending(path: "dex-voice-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        // Legacy tiny-voca directory and superseded model exports get cleaned up once a new model downloads.
        try FileManager.default.createDirectory(at: directory.appending(path: "tiny-voca-old"), withIntermediateDirectories: true)
        let legacyDir = directory.appending(path: "models-\(VoiceText.reverbRevision)")
        try FileManager.default.createDirectory(at: legacyDir, withIntermediateDirectories: true)
        let legacyMlxFile = legacyDir.appending(path: VoiceModelKey.reverbMlxInt4.rawValue)
        let legacyCoreMLEncFile = legacyDir.appending(path: VoiceModelKey.reverbCodecEncoderCoreML.rawValue)
        try Data("stale".utf8).write(to: legacyMlxFile)
        try Data("stale".utf8).write(to: legacyCoreMLEncFile)

        let store = VoiceModelStore(directory: directory)
        let server = VoiceServer(server: URL(string: "https://bundle.test")!, token: "tok", session: StubProtocol.session)
        let fractions = Fractions()
        let files = try await store.ensureBundle([.reverbTokenizer, .whisperTokenizer], from: server) { fractions.add($0) }
        #expect(try Data(contentsOf: try #require(files[.reverbTokenizer])) == modelB)
        #expect(try Data(contentsOf: try #require(files[.whisperTokenizer])) == modelA)
        #expect(fractions.values.last == 1.0 && fractions.values == fractions.values.sorted())
        #expect(!FileManager.default.fileExists(atPath: directory.appending(path: "tiny-voca-old").path))
        #expect(!FileManager.default.fileExists(atPath: legacyMlxFile.path))
        #expect(!FileManager.default.fileExists(atPath: legacyCoreMLEncFile.path))
        // Cached on second call: no more downloads.
        _ = try await store.ensureBundle([.reverbTokenizer, .whisperTokenizer], from: server) { _ in }
        #expect(downloads.count == 2)
        #expect(try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
    }

    @Test func aBrokenDownloadKeepsNothing() async throws {
        StubProtocol.register("shortmodel.test") { _, _ in (200, ["Content-Length": "1000"], Data(count: 10)) }
        StubProtocol.register("nomodel.test") { _, _ in (401, [:], Data()) }
        let directory = FileManager.default.temporaryDirectory.appending(path: "dex-voice-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = VoiceModelStore(directory: directory)
        await #expect(throws: (any Error).self) {
            try await store.file(.reverbTokenizer, from: VoiceServer(server: URL(string: "https://shortmodel.test")!, token: "tok", session: StubProtocol.session)) { _ in }
        }
        await #expect(throws: VoiceError.signedOut) {
            try await store.file(.reverbTokenizer, from: VoiceServer(server: URL(string: "https://nomodel.test")!, token: "tok", session: StubProtocol.session)) { _ in }
        }
        #expect(await store.cachedFile(for: .reverbTokenizer) == nil)
    }
}

// MARK: - The call

/// Waits for a condition (two seconds at most).
@MainActor
func until(_ condition: @MainActor () -> Bool, sourceLocation: SourceLocation = #_sourceLocation) async throws {
    for _ in 0..<400 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(5))
    }
    Issue.record("Timed out waiting", sourceLocation: sourceLocation)
    throw CancellationError()
}

/// A first download that moves on a quarter only when the test calls `step()`, so every step can be seen however busy
/// the machine is (a timed one can finish between two looks). Speech comes from a quick `MockSynthesizer`.
final class SteppedDownload: VoiceSynthesizing {
    private let steps: AsyncStream<Void>
    private let next: AsyncStream<Void>.Continuation
    private let speech = MockSynthesizer(delay: .milliseconds(5))

    init() { (steps, next) = AsyncStream.makeStream() }

    func step() { next.yield() }

    func prepare(progress: @escaping @Sendable (Double) -> Void) async throws {
        var done = 0
        for await _ in steps {
            done += 1
            progress(Double(done) / 4)
            if done == 4 { return }
        }
    }

    func synthesize(_ text: String, voice: Voice, language: ReverbLanguage?, updatedAt: Double?) async throws -> [Float] {
        try await speech.synthesize(text, voice: voice, language: language, updatedAt: updatedAt)
    }
}

@MainActor
@Suite struct VoiceCallTests {
    final class Sent: @unchecked Sendable {
        var texts: [String] = []
        var failure: Error?
    }

    struct Setup {
        let call: VoiceCall
        let listener: MockListener
        let synthesizer: MockSynthesizer
        let player: MockPlayer
        let sent: Sent
    }

    /// `trailingEndOfTurn`: tests that wait out something else first (a real-time wait a busy machine can stretch) give
    /// themselves a second, so only a stall that long ends the turn early.
    func makeCall(speed: Double = 0, download: Bool = false, synthesizer: MockSynthesizer? = nil,
                  trailingEndOfTurn: Duration = .milliseconds(250)) async throws -> Setup {
        let listener = MockListener()
        let synthesizer = synthesizer ?? MockSynthesizer(delay: .milliseconds(5), download: download)
        let player = MockPlayer(speed: speed)
        let sent = Sent()
        let call = VoiceCall(voice: .enFemaleNarrator, listener: listener, synthesizer: synthesizer, player: player,
                             endOfTurn: .milliseconds(60), trailingEndOfTurn: trailingEndOfTurn, relisten: .milliseconds(20),
                             shortPhraseHold: .milliseconds(30)) { text in
            if let failure = sent.failure { throw failure }
            sent.texts.append(text)
        }
        Task { await call.start() }
        try await until { call.phase == .listening }
        return Setup(call: call, listener: listener, synthesizer: synthesizer, player: player, sent: sent)
    }

    @Test func aPauseSendsWhatYouSaid() async throws {
        let s = try await makeCall()
        #expect(s.listener.isListening && s.call.status == "Listening")
        s.listener.hear("what's")
        s.listener.hear("what's the weather")
        #expect(s.call.heard == "what's the weather" && s.sent.texts.isEmpty)
        try await until { s.sent.texts == ["what's the weather"] }
        #expect(s.call.phase == .thinking && s.call.status == "Thinking…")
        #expect(s.listener.sessions == 2 && s.listener.isListening)
        s.listener.hear("one", final: true)
        s.listener.hear("two", final: true)
        s.listener.hear("three")
        try await until { s.sent.texts.count == 2 }
        #expect(s.sent.texts[1] == "one two three")
    }

    @Test func readsTheReplySentenceBySentenceAsItStreams() async throws {
        let s = try await makeCall()
        s.listener.hear("hello")
        try await until { s.call.phase == .thinking }
        s.call.reply(CallReply(key: "1", text: "Hi there! How", done: false))
        // A short phrase waits a moment for the next one, then it's read on its own; it's thinking until it plays.
        #expect(s.call.phase == .thinking)
        try await until { s.player.waiting == 1 }
        #expect(await s.synthesizer.requests == ["Hi there!"])
        #expect(s.call.saying == "Hi there!" && s.call.status == "Speaking")
        s.call.reply(CallReply(key: "1", text: "Hi there! How are **you** today? Fine", done: false))
        s.call.reply(CallReply(key: "1", text: "Hi there! How are **you** today? Fine `thanks`", done: true))
        try await until { s.player.waiting == 3 }
        #expect(await s.synthesizer.requests == ["Hi there!", "How are you today?", "Fine thanks."])
        s.player.finishNext()
        s.player.finishNext()
        #expect(s.call.phase == .speaking)
        s.player.finishNext()
        try await until { s.call.phase == .listening }
        #expect(s.call.saying.isEmpty)
    }

    @Test func staysThinkingUntilTheReplyIsOver() async throws {
        let s = try await makeCall()
        s.listener.hear("hello")
        try await until { s.call.phase == .thinking }
        s.call.reply(CallReply(key: "1", text: "One. Two", done: false))
        try await until { s.player.waiting == 1 }
        s.player.finishNext()
        try await until { s.call.phase == .thinking }
        s.call.reply(CallReply(key: "1", text: "One. Two", done: true))
        try await until { s.player.waiting == 1 }
        s.player.finishNext()
        try await until { s.call.phase == .listening }
    }

    @Test func keepsTheReplyInOrder() async throws {
        let synthesizer = MockSynthesizer(delay: .milliseconds(5)) { text in text.hasPrefix("First") ? .milliseconds(80) : .milliseconds(1) }
        let s = try await makeCall(synthesizer: synthesizer)
        s.listener.hear("go")
        try await until { s.call.phase == .thinking }
        s.call.reply(CallReply(key: "1", text: "First one is slow. Second", done: false))
        s.call.reply(CallReply(key: "1", text: "First one is slow. Second one is quick. Third", done: false))
        s.call.reply(CallReply(key: "1", text: "First one is slow. Second one is quick. Third one too.", done: true))
        try await until { s.player.waiting == 3 }
        #expect(await synthesizer.spoken == ["First one is slow.", "Second one is quick.", "Third one too."])
    }

    @Test func aShortPhraseIsReadWithTheNextAndPhrasesGetABeatBetweenThem() async throws {
        let s = try await makeCall()
        s.listener.hear("hello")
        try await until { s.call.phase == .thinking }
        s.call.reply(CallReply(key: "1", text: "Got it. ", done: false))
        s.call.reply(CallReply(key: "1", text: "Got it. Here's what I found in the docs. It", done: false))
        try await until { s.player.waiting == 1 }
        #expect(await s.synthesizer.requests == ["Got it. Here's what I found in the docs."])
        s.call.reply(CallReply(key: "1", text: "Got it. Here's what I found in the docs. It works with any voice.", done: true))
        try await until { s.player.waiting == 2 }
        // The next phrase starts with Reverb's beat after a full stop, since the one before is still playing.
        let first = s.player.played[0], second = s.player.played[1]
        #expect(!first.prefix(100).allSatisfy { $0 == 0 })
        #expect(second.prefix(Int(0.375 * Double(VoiceText.sampleRate))).allSatisfy { $0 == 0 })
    }

    @Test func aReplyFromBeforeTheCallIsntRead() async throws {
        let s = try await makeCall()
        s.call.reply(CallReply(key: "0", text: "An old answer. From before.", done: true))
        s.call.reply(CallReply(key: "0", text: "An old answer. From before. Still streaming.", done: true))
        try await Task.sleep(for: .milliseconds(50))
        #expect(await s.synthesizer.requests.isEmpty)
        #expect(s.call.phase == .listening)
        s.listener.hear("and now")
        try await until { s.call.phase == .thinking }
        s.call.reply(CallReply(key: "1", text: "New answer.", done: true))
        try await until { s.player.waiting == 1 }
    }

    @Test func talkingOverThemStopsThem() async throws {
        let s = try await makeCall()
        s.listener.hear("tell me a story")
        try await until { s.call.phase == .thinking }
        s.call.reply(CallReply(key: "1", text: "Once upon a time. There was a fox. It", done: false))
        try await until { s.player.waiting == 2 }
        #expect(await s.synthesizer.requests == ["Once upon a time.", "There was a fox."])
        s.listener.hear("hmm")
        #expect(s.call.phase == .speaking && s.player.stops == 0)
        s.listener.hear("hmm wait")
        #expect(s.call.phase == .listening && s.player.stops == 1 && s.player.waiting == 0 && s.call.saying.isEmpty)
        s.call.reply(CallReply(key: "1", text: "Once upon a time. There was a fox. It ran away. The end.", done: true))
        try await Task.sleep(for: .milliseconds(40))
        #expect(await s.synthesizer.requests == ["Once upon a time.", "There was a fox."])
        try await until { s.sent.texts == ["tell me a story", "hmm wait"] }
        s.call.reply(CallReply(key: "2", text: "Sure, I'll stop.", done: true))
        try await until { s.player.waiting == 1 }
        #expect(await s.synthesizer.requests.last == "Sure, I'll stop.")
    }

    @Test func theirOwnVoiceThroughTheMicrophoneIsntYou() async throws {
        let s = try await makeCall()
        s.listener.hear("hi")
        try await until { s.call.phase == .thinking }
        s.call.reply(CallReply(key: "1", text: "Nice to see you again friend. Bye", done: false))
        try await until { s.player.waiting == 1 }
        s.listener.hear("nice to see you again")
        #expect(s.call.phase == .speaking && s.player.stops == 0 && s.call.heard == "hi")
        try await Task.sleep(for: .milliseconds(100))
        #expect(s.sent.texts == ["hi"])
        s.listener.hear("nice to see you again no stop please now")
        #expect(s.player.stops == 1)
    }

    @Test func muteStopsListening() async throws {
        let s = try await makeCall()
        s.call.setMuted(true)
        #expect(!s.listener.isListening && s.call.status == "Muted")
        s.listener.hear("not heard")
        #expect(s.call.heard.isEmpty)
        s.call.setMuted(false)
        #expect(s.listener.isListening && s.listener.sessions == 2 && s.call.status == "Listening")
    }

    @Test func recognitionStartsAgainWhenItStopsAndYourWordsCarryOn() async throws {
        let s = try await makeCall(trailingEndOfTurn: .seconds(1))
        // The session ending by itself isn't the end of your turn: the pause after your words is.
        s.listener.hear("remind me to")
        s.listener.end()
        try await until { s.listener.isListening && s.listener.sessions == 2 }
        #expect(s.sent.texts.isEmpty)
        s.listener.hear("call my sister")
        try await until { s.sent.texts == ["remind me to call my sister"] }
    }

    @Test func wordsThatTrailOffWaitLonger() async throws {
        let s = try await makeCall(trailingEndOfTurn: .seconds(1))
        s.listener.hear("can you check the")
        try await Task.sleep(for: .milliseconds(150))
        #expect(s.sent.texts.isEmpty)
        try await until { s.sent.texts == ["can you check the"] }
    }

    @Test func endingStopsEverything() async throws {
        let s = try await makeCall()
        s.listener.hear("hello")
        try await until { s.call.phase == .thinking }
        s.call.reply(CallReply(key: "1", text: "Hello! And", done: false))
        try await until { s.player.waiting == 1 }
        s.call.end()
        #expect(s.call.phase == .ended && s.call.status == "Call ended" && s.call.isOver)
        #expect(s.player.closed && !s.listener.isListening && s.call.level == 0)
        s.call.reply(CallReply(key: "1", text: "Hello! And more. Lots more.", done: true))
        s.call.setMuted(true)
        try await Task.sleep(for: .milliseconds(30))
        #expect(await s.synthesizer.requests == ["Hello!"] && s.call.phase == .ended && !s.call.muted)
    }

    @Test func noMicrophoneEndsTheCall() async throws {
        let s = try await makeCall()
        s.listener.failure("Dex needs the microphone for calls.")
        #expect(s.call.phase == .failed && s.call.error == "Dex needs the microphone for calls." && s.call.isOver)
        #expect(s.player.closed && !s.listener.isListening)
    }

    @Test func aMessageThatDidntSendSaysSo() async throws {
        let s = try await makeCall()
        s.sent.failure = AgentError.remote("Chat not found")
        s.listener.hear("hello")
        try await until { s.call.error != nil }
        #expect(s.call.phase == .listening && s.call.error == "Chat not found")
    }

    @Test func theFirstCallDownloadsTheVoice() async throws {
        let listener = MockListener()
        let download = SteppedDownload()
        let call = VoiceCall(voice: .enMaleNarrator1, listener: listener, synthesizer: download, player: MockPlayer()) { _ in }
        Task { await call.start() }
        // It listens at once, and says how far the voice has come.
        for percent in [25, 50, 75] {
            download.step()
            try await until { call.status == "Getting their voice ready… \(percent)%" }
            #expect(listener.isListening)
        }
        download.step()
        try await until { call.phase == .listening && call.downloading == nil }
        call.end()
    }

    @Test func aReplyDuringTheDownloadKeepsSpeaking() async throws {
        let listener = MockListener()
        let player = MockPlayer(speed: 0)
        let download = SteppedDownload()
        let call = VoiceCall(voice: .enFemaleNarrator, listener: listener, synthesizer: download, player: player,
                             endOfTurn: .milliseconds(40)) { _ in }
        Task { await call.start() }
        download.step()
        try await until { call.downloading != nil }
        listener.hear("quick question")
        try await until { listener.sessions == 2 }
        #expect(call.phase == .starting && call.downloading != nil)
        call.reply(CallReply(key: "1", text: "Sure thing. Ask", done: false))
        try await until { player.waiting == 1 }
        // The rest of the voice arrives while the reply plays.
        for _ in 0..<3 { download.step() }
        try await until { call.downloading == nil }
        #expect(call.phase == .speaking && call.status == "Speaking")
        player.finishNext()
        try await until { call.phase == .thinking }
        call.end()
    }

    @Test func theLatestReplyIsTheOneAfterYourLastWords() {
        func assistant(_ text: String, at timestamp: Double) -> AssistantMessage {
            AssistantMessage(content: [.thinking("hmm", redacted: false), .text(text)], timestamp: timestamp)
        }
        let items: [DisplayItem] = [
            .user(id: "u1", text: "hi", images: 0),
            .assistant(id: "a1", messages: [assistant("Old.", at: 1)], streaming: false, endedAt: 2),
            .user(id: "u2", text: "and?", images: 0),
            .assistant(id: "a2", messages: [assistant("Let me look.", at: 1_700_000_000_123), AssistantMessage(content: [.text("")], timestamp: 5), assistant("Found it.", at: 6)],
                       streaming: true, endedAt: nil)
        ]
        let reply = CallReply.latest(items, running: true)
        #expect(reply == CallReply(key: "1700000000123", text: "Let me look.\n\nFound it.", done: false))
        #expect(CallReply.latest(items.dropLast().map { $0 }, running: false) == nil)
        let finished: [DisplayItem] = Array(items.dropLast()) + [.assistant(id: "a2", messages: [assistant("Done.", at: 9)], streaming: false, endedAt: 10)]
        #expect(CallReply.latest(finished, running: false)?.done == true)
        #expect(CallReply.latest(finished, running: true)?.done == false)
    }

    @Test func pushToTalkSendNowAndInterruptAbortServer() async throws {
        let listener = MockListener()
        let player = MockPlayer(speed: 0)
        let synthesizer = MockSynthesizer(delay: .milliseconds(5))
        let sent = Sent()
        let interrupts = Counter()
        let call = VoiceCall(
            voice: .enFemaleNarrator,
            listener: listener,
            synthesizer: synthesizer,
            player: player,
            endOfTurn: .seconds(5),
            relisten: .milliseconds(10),
            onInterrupt: { _ = interrupts.next() }
        ) { text in sent.texts.append(text) }
        await call.start()

        // sendNow flushes immediately without waiting 5s for endOfTurn.
        listener.hear("quick check")
        #expect(sent.texts.isEmpty)
        call.sendNow()
        try await until { sent.texts == ["quick check"] }
        #expect(call.turns.last?.role == .user && call.turns.last?.text == "quick check")

        // interrupt silences audio AND triggers onInterrupt to abort the server run.
        call.reply(CallReply(key: "1", text: "Checking now. Here is more", done: false))
        try await until { player.waiting == 1 }
        call.interrupt()
        #expect(call.phase == .listening && player.stops == 1 && call.saying.isEmpty)
        try await until { interrupts.count == 1 }

        // Push-to-talk holds until release, then sends at 0ms.
        call.setPushToTalk(true)
        #expect(call.pushToTalk && !listener.isListening)
        call.beginHold()
        #expect(call.holding && listener.isListening)
        listener.hear("send on release")
        #expect(sent.texts == ["quick check"])
        call.endHold()
        #expect(!call.holding)
        try await until { sent.texts == ["quick check", "send on release"] }
        call.end()
    }
}

/// Opt-in real ExecuTorch end-to-end smoke test (set `DEX_VOICE_SMOKE_DIR` to a folder containing the downloaded
/// `.pte`, tokenizer, and `en_female_narrator.json` files and run with `swift test -Xlinker -all_load --filter ReverbSmokeTests`).
@Suite(.enabled(if: ProcessInfo.processInfo.environment["DEX_VOICE_SMOKE_DIR"] != nil))
struct ReverbSmokeTests {
    @Test func reverbSynthesisCloningAndWhisperRunEndToEnd() async throws {
        let srcDir = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["DEX_VOICE_SMOKE_DIR"]))
        let storeDir = FileManager.default.temporaryDirectory.appending(path: "dex-et-smoke-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: storeDir) }

        let fm = FileManager.default
        let mapping: [(String, VoiceModelKey)] = [
            ("reverb_xnnpack_8da8w.pte", .reverbXnnpack8da8w),
            ("codec_decoder_coreml_fp16.pte", .reverbCodecDecoderCoreML),
            ("codec_encoder_xnnpack_int8.pte", .reverbCodecEncoderXnnpack),
            ("whisper_base_coreml_fp16.pte", .whisperBaseCoreML),
            ("reverb-tokenizer.json", .reverbTokenizer),
            ("whisper-tokenizer.json", .whisperTokenizer)
        ]
        for (srcName, key) in mapping {
            let folder = storeDir.appending(path: "models-\(key.version)", directoryHint: .isDirectory)
            try fm.createDirectory(at: folder, withIntermediateDirectories: true)
            try fm.createSymbolicLink(at: folder.appending(path: key.rawValue), withDestinationURL: srcDir.appending(path: srcName))
        }
        let presetFolder = storeDir.appending(path: "presets-\(VoiceText.reverbRevision)", directoryHint: .isDirectory)
        try fm.createDirectory(at: presetFolder, withIntermediateDirectories: true)
        try fm.createSymbolicLink(
            at: presetFolder.appending(path: "en_female_narrator.json"),
            withDestinationURL: srcDir.appending(path: "en_female_narrator.json")
        )

        let server = VoiceServer(server: URL(string: "https://smoke-custom.test")!, token: "tok", session: StubProtocol.session)
        let store = VoiceModelStore(directory: storeDir)

        // 1. Reverb-TTS synthesis (XNNPACK 8da8w backbone + CoreML fp16 Higgs codec decoder)
        let synth = ReverbSynthesizer(server: server, store: store)
        let text = "Hello from Dex! Voice calls and voice cloning are working great today."
        let audio24k = try await synth.synthesize(text, voice: .enFemaleNarrator, language: .en, updatedAt: nil)
        let peak = audio24k.map { abs($0) }.max() ?? 0
        #expect(audio24k.count >= VoiceCodec.minFrames * VoiceCodec.frameSamples)
        #expect(peak > 0.05 && peak <= 1.0)
        #expect(audio24k.allSatisfy { $0.isFinite })

        // 2. Unload TTS, transcribe synthesized speech with CoreML fp16 Whisper
        await synth.unload()
        let synth16k = VoiceAudioDecoder.resample(audio24k, from: Double(VoiceText.sampleRate), to: Double(VoiceText.whisperSampleRate))
        let whisper = WhisperTranscriber(server: server, store: store)
        let transcript = try await whisper.transcribe(samples16k: synth16k, language: nil, task: .transcribe) { _ in }
        let words = Set(VoiceText.words(transcript.text))
        #expect(transcript.language == .en)
        #expect(words.contains("voice") && words.contains("working"))

        // 3. Unload Whisper, encode a 12-second voice clip AND a full 20-second clip with XNNPACK int8 codec encoder
        await whisper.unload()
        let clip12s = Array(repeating: audio24k, count: 4).flatMap { $0 }.prefix(12 * VoiceText.sampleRate)
        let cloned = try await synth.cloneVoice(samples24k: Array(clip12s), transcript: "\(text) \(text) \(text)", language: .en) { _ in }
        let decodedCodes = try VoiceCodec.decodeCodesB64(cloned.codesB64)
        #expect(cloned.frames == 300)
        #expect(decodedCodes.count == VoiceCodec.codebooks * cloned.frames)
        #expect(decodedCodes.allSatisfy { $0 >= 0 && $0 < Int32(VoiceCodec.codes) })
        // Guard against degenerate all-zero encoder output.
        #expect(Set(decodedCodes.prefix(cloned.frames)).count > 20)

        let clip20s = Array(repeating: audio24k, count: 6).flatMap { $0 }.prefix(20 * VoiceText.sampleRate)
        let cloned20s = try await synth.cloneVoice(samples24k: Array(clip20s), transcript: text, language: .en) { _ in }
        #expect(cloned20s.frames == VoiceCodec.maxFrames)

        // 4. Serve the cloned voice from stub server, synthesize a NEW sentence in the cloned voice, and roundtrip via Whisper!
        let customData = CustomVoiceData(
            id: "custom-smoke-1",
            name: "Smoke Clone",
            language: cloned.language,
            transcript: cloned.transcript,
            frames: cloned.frames,
            speechFrames: cloned.speechFrames,
            duration: cloned.duration,
            createdAt: 1,
            updatedAt: 1,
            codesB64: cloned.codesB64
        )
        let customPayload = try JSONEncoder.dex.encode(customData)
        StubProtocol.register("smoke-custom.test") { request, _ in
            if request.url?.path() == "/api/voice/custom/custom-smoke-1" {
                return (200, ["Content-Type": "application/json"], customPayload)
            }
            return (404, [:], Data())
        }
        let clonedSpeech = try await synth.synthesize("Your cloned voice is working great on iPhone.", voice: Voice(rawValue: "custom-smoke-1")!, language: .en, updatedAt: 1)
        let clonedPeak = clonedSpeech.map { abs($0) }.max() ?? 0
        #expect(clonedSpeech.count > VoiceText.sampleRate)
        #expect(clonedPeak > 0.05 && clonedPeak <= 1.0)

        await synth.unload()
        let cloned16k = VoiceAudioDecoder.resample(clonedSpeech, from: Double(VoiceText.sampleRate), to: Double(VoiceText.whisperSampleRate))
        let clonedTranscript = try await whisper.transcribe(samples16k: cloned16k, language: .en, task: .transcribe) { _ in }
        let clonedWords = Set(VoiceText.words(clonedTranscript.text))
        #expect(clonedWords.contains("voice") && clonedWords.contains("working"), "Whisper heard: \(clonedTranscript.text)")
    }
}
