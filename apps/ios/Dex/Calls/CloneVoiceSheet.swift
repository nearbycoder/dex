@preconcurrency import AVFoundation
import DexCore
import DexVoice
import SwiftUI
import UniformTypeIdentifiers

/// Voice Cloning Studio sheet:
/// 1. Upload a 3–20s audio file (WAV/M4A/MP3/AAC/FLAC) or record directly with the microphone.
/// 2. Transcribe or translate on-device using Whisper (downloaded lazily on demand).
/// 3. Encode into compact `[8, frames]` Reverb-TTS codec codes on-device (Higgs Audio v2 encoder downloaded lazily)
///    and save to DexAgent so the cloned voice syncs across Web, iOS, and Android.
struct CloneVoiceSheet: View {
    @Environment(DexClient.self) private var client
    @Environment(\.dismiss) private var dismiss

    let onSaved: (CustomVoiceSummary) -> Void

    @State private var name = ""
    @State private var transcript = ""
    @State private var language: ReverbLanguage = .en
    @State private var autoDetectLanguage = true
    @State private var whisperTask: WhisperTask = .transcribe

    @State private var clip: DecodedVoiceClip?
    @State private var clipName: String?
    @State private var importingFile = false
    @State private var decodingFile = false

    @State private var recording = false
    @State private var recordingSeconds: Double = 0
    @State private var recorder: MicClipRecorder?

    @State private var playingClip = false
    @State private var clipPlayer: EnginePlayer?

    @State private var transcribing = false
    @State private var transcribeProgress: Double?

    @State private var cloning = false
    @State private var cloneProgress: Double?
    @State private var error: String?

    private var canSave: Bool {
        clip != nil && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !transcribing && !cloning && !recording
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 12) {
                        Button {
                            importingFile = true
                        } label: {
                            Label("Upload Audio", systemImage: "arrow.up.doc")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .disabled(recording || decodingFile || cloning)
                        .accessibilityIdentifier("voice.clone.upload")

                        Button {
                            Task { await toggleRecording() }
                        } label: {
                            Label(
                                recording ? "Stop (\(String(format: "%.1fs", recordingSeconds)))" : "Record",
                                systemImage: recording ? "stop.circle.fill" : "mic.fill"
                            )
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(recording ? .red : .dexAccent)
                        .disabled(decodingFile || cloning)
                        .accessibilityIdentifier("voice.clone.record")
                    }
                    .padding(.vertical, 4)

                    if decodingFile {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Decoding audio…").font(.subheadline).foregroundStyle(.secondary)
                        }
                    }

                    if let clip {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Button {
                                    togglePlayClip(clip)
                                } label: {
                                    Image(systemName: playingClip ? "stop.fill" : "play.fill")
                                        .font(.body.weight(.semibold))
                                        .frame(width: 32, height: 32)
                                        .background(Color.dexAccent.opacity(0.15), in: Circle())
                                        .foregroundStyle(Color.dexAccent)
                                }
                                .buttonStyle(.plain)

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(clipName ?? "Voice sample")
                                        .font(.subheadline.weight(.medium))
                                        .lineLimit(1)
                                    Text("\(String(format: "%.1f", clip.duration))s · 24 kHz mono")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Button(role: .destructive) {
                                    stopPlaying()
                                    self.clip = nil
                                    self.clipName = nil
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                            }

                            WaveformBars(peaks: clip.peaks)
                                .frame(height: 36)
                        }
                        .padding(.vertical, 4)
                    }
                } header: {
                    Text("1. Reference Audio (3–20 seconds)")
                } footer: {
                    Text("Use clear speech with minimal background noise. Reverb-TTS clones tone, accent, and pacing from 3 to 20 seconds.")
                }

                Section {
                    Picker("Task", selection: $whisperTask) {
                        ForEach(WhisperTask.allCases) { task in
                            Text(task.label).tag(task)
                        }
                    }
                    .pickerStyle(.segmented)
                    .disabled(transcribing || cloning)

                    Toggle("Auto-detect language", isOn: $autoDetectLanguage)
                        .disabled(transcribing || cloning)

                    Picker("Voice language", selection: $language) {
                        ForEach(ReverbLanguage.allCases) { lang in
                            Text(lang.label).tag(lang)
                        }
                    }
                    .disabled(transcribing || cloning)

                    Button {
                        Task { await runWhisper() }
                    } label: {
                        HStack {
                            Label(
                                transcribing ? "Running Whisper…" : (whisperTask == .translate ? "Translate with Whisper" : "Transcribe with Whisper"),
                                systemImage: "waveform.badge.magnifyingglass"
                            )
                            Spacer()
                            if transcribing {
                                if let p = transcribeProgress, p < 0.99 {
                                    Text("\(Int((p * 100).rounded()))%")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .monospacedDigit()
                                }
                                ProgressView()
                            }
                        }
                    }
                    .disabled(clip == nil || transcribing || cloning)
                    .accessibilityIdentifier("voice.clone.transcribe")

                    TextField(
                        "Transcript",
                        text: $transcript,
                        prompt: Text("Exact word-for-word transcript of what is said in the audio clip…"),
                        axis: .vertical
                    )
                    .lineLimit(3...8)
                    .disabled(cloning)
                    .accessibilityIdentifier("voice.clone.transcript")
                } header: {
                    Text("2. Transcript (On-Device Whisper)")
                } footer: {
                    Text("Whisper downloads on demand the first time you transcribe. Review the transcript so it matches the clip word-for-word.")
                }

                Section {
                    TextField("Voice name", text: $name, prompt: Text("e.g. Josh, Studio Narrator"))
                        .disabled(cloning)
                        .accessibilityIdentifier("voice.clone.name")
                } header: {
                    Text("3. Save & Sync")
                } footer: {
                    Text("Encoded on-device (~6 KB of codec tokens) and synced to Web, iOS, and Android. Raw audio is never uploaded.")
                }

                if cloning, let cloneProgress {
                    Section {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(cloneProgress < 0.9 ? "Downloading voice encoder…" : "Encoding voice…")
                                    .font(.subheadline)
                                Spacer()
                                Text("\(Int((cloneProgress * 100).rounded()))%")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .monospacedDigit()
                            }
                            ProgressView(value: cloneProgress)
                        }
                    }
                }

                if let error {
                    Section { FieldProblem(text: error) }
                }
            }
            .navigationTitle("Clone a Voice")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(cloning)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await encodeAndSave() }
                    } label: {
                        if cloning { ProgressView() } else { Text("Clone & Save") }
                    }
                    .disabled(!canSave)
                    .accessibilityIdentifier("voice.clone.save")
                }
            }
            .fileImporter(isPresented: $importingFile, allowedContentTypes: [.audio]) { result in
                switch result {
                case .success(let url):
                    Task { await loadPickedFile(url) }
                case .failure(let err):
                    error = err.localizedDescription
                }
            }
            .onDisappear {
                stopPlaying()
                recorder?.cancel()
            }
        }
    }

    private func loadPickedFile(_ url: URL) async {
        stopPlaying()
        decodingFile = true
        error = nil
        defer { decodingFile = false }
        do {
            let decoded = try await VoiceAudioDecoder.decodeFile(at: url)
            clip = decoded
            clipName = url.lastPathComponent
            if name.isEmpty {
                let stem = url.deletingPathExtension().lastPathComponent
                if !stem.isEmpty { name = String(stem.prefix(VoiceCodec.maxNameChars)) }
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func toggleRecording() async {
        if recording {
            stopRecording()
            return
        }
        stopPlaying()
        error = nil
        if LaunchOptions.current.mock {
            // Synthesize a 4s mock tone clip in demo/UI test mode.
            let samples24k = (0..<(4 * VoiceText.sampleRate)).map { Float(sin(Double($0) * 0.04) * 0.25) }
            let samples16k = (0..<(4 * VoiceText.whisperSampleRate)).map { Float(sin(Double($0) * 0.06) * 0.25) }
            clip = DecodedVoiceClip(samples16k: samples16k, samples24k: samples24k, duration: 4.0, peaks: VoiceAudioDecoder.computePeaks(samples24k))
            clipName = "Mic recording"
            if name.isEmpty { name = "My Voice" }
            return
        }
        guard await AVAudioApplication.requestRecordPermission() else {
            error = "Allow microphone access in Settings → Dex to record a voice sample."
            return
        }
        do {
            let rec = try MicClipRecorder(
                onTick: { seconds in
                    Task { @MainActor in
                        recordingSeconds = seconds
                        if seconds >= Double(VoiceCodec.maxSeconds) {
                            stopRecording()
                        }
                    }
                }
            )
            try rec.start()
            recorder = rec
            recordingSeconds = 0
            recording = true
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func stopRecording() {
        recording = false
        guard let rec = recorder else { return }
        recorder = nil
        guard let fileURL = rec.stop() else { return }
        Task {
            decodingFile = true
            defer {
                decodingFile = false
                try? FileManager.default.removeItem(at: fileURL)
            }
            do {
                let decoded = try await VoiceAudioDecoder.decodeFile(at: fileURL)
                clip = decoded
                clipName = "Mic recording"
                if name.isEmpty { name = "My Voice" }
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func togglePlayClip(_ clip: DecodedVoiceClip) {
        if playingClip {
            stopPlaying()
            return
        }
        let player = EnginePlayer(audio: CallAudio(listens: false))
        clipPlayer = player
        playingClip = true
        player.play(clip.samples24k) {
            stopPlaying()
        }
    }

    private func stopPlaying() {
        clipPlayer?.close()
        clipPlayer = nil
        playingClip = false
    }

    private func runWhisper() async {
        guard let clip else { return }
        transcribing = true
        transcribeProgress = 0
        error = nil
        defer {
            transcribing = false
            transcribeProgress = nil
        }
        do {
            let transcriber = Calls.transcriber(for: client)
            let result = try await transcriber.transcribe(
                samples16k: clip.samples16k,
                language: autoDetectLanguage ? nil : language,
                task: whisperTask
            ) { fraction in
                Task { @MainActor in
                    transcribeProgress = fraction
                }
            }
            transcript = result.text
            language = result.language
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func encodeAndSave() async {
        guard let clip else { return }
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty, !trimmedTranscript.isEmpty else { return }

        stopPlaying()
        cloning = true
        cloneProgress = 0
        error = nil
        defer {
            cloning = false
            cloneProgress = nil
        }
        do {
            let cloner = Calls.cloner(for: client)
            let encoded = try await cloner.cloneVoice(
                samples24k: clip.samples24k,
                transcript: trimmedTranscript,
                language: language
            ) { fraction in
                Task { @MainActor in
                    cloneProgress = fraction
                }
            }
            let draft = CustomVoiceDraft(
                name: trimmedName,
                language: encoded.language,
                transcript: encoded.transcript,
                frames: encoded.frames,
                speechFrames: encoded.speechFrames,
                codesB64: encoded.codesB64
            )
            let saved = try await client.saveVoice(draft)
            onSaved(saved)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct WaveformBars: View {
    let peaks: [Float]

    var body: some View {
        GeometryReader { geo in
            HStack(alignment: .center, spacing: 2) {
                ForEach(Array(peaks.enumerated()), id: \.offset) { _, peak in
                    Capsule()
                        .fill(Color.dexAccent.opacity(0.75))
                        .frame(maxWidth: .infinity)
                        .frame(height: max(4, CGFloat(peak) * geo.size.height))
                }
            }
            .frame(maxHeight: .infinity)
        }
    }
}

/// Records up to 20 seconds of mono 24 kHz linear PCM WAV audio to a temporary file.
private final class MicClipRecorder: @unchecked Sendable {
    private let url: URL
    private let recorder: AVAudioRecorder
    private let onTick: @Sendable (Double) -> Void
    private var timer: Timer?
    private var startedAt: Date?

    init(onTick: @escaping @Sendable (Double) -> Void) throws {
        self.onTick = onTick
        self.url = FileManager.default.temporaryDirectory.appending(path: "dex-voice-clip-\(UUID().uuidString).wav")
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try session.setActive(true)
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: VoiceText.sampleRate,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false
        ]
        self.recorder = try AVAudioRecorder(url: url, settings: settings)
    }

    func start() throws {
        recorder.prepareToRecord()
        guard recorder.record() else { throw VoiceError("Couldn't start microphone recording.") }
        startedAt = Date()
        let onTick = onTick
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            guard let startedAt = self?.startedAt else { return }
            onTick(Date().timeIntervalSince(startedAt))
        }
    }

    func stop() -> URL? {
        timer?.invalidate()
        timer = nil
        recorder.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        AppAudio.useDefault()
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    func cancel() {
        _ = stop()
        try? FileManager.default.removeItem(at: url)
    }
}
