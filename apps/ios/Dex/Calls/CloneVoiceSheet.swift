@preconcurrency import AVFoundation
import DexCore
import DexVoice
import SwiftUI
import UniformTypeIdentifiers

/// Voice Cloning Studio sheet:
/// 1. Record directly with the microphone (live waveform & 3–20s guide) or import a WAV/M4A/MP3/AAC/FLAC clip.
/// 2. Optionally transcribe or translate on-device using Whisper (downloaded lazily on demand).
/// 3. Encode into compact `[8, frames]` Reverb-TTS codec codes on-device (Higgs Audio v2 encoder downloaded lazily)
///    and save to DexAgent so the cloned voice syncs across Web, iOS, and Android.
struct CloneVoiceSheet: View {
    @Environment(DexClient.self) private var client
    @Environment(\.dismiss) private var dismiss

    let onSaved: (CustomVoiceSummary) -> Void

    private enum Field: Hashable { case transcript, name }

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
    @State private var liveLevels: [Float] = []
    @State private var recorder: MicClipRecorder?

    @State private var playingClip = false
    @State private var clipPlayer: EnginePlayer?

    @State private var transcribing = false
    @State private var transcribeProgress: Double?

    @State private var cloning = false
    @State private var cloneProgress: Double?
    @State private var error: String?
    @FocusState private var focusedField: Field?

    private var canSave: Bool {
        clip != nil &&
        !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !transcribing && !cloning && !recording && !decodingFile
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    sampleCard
                    transcriptCard
                    nameCard

                    if cloning, let cloneProgress {
                        encodingCard(progress: cloneProgress)
                    }

                    if let error {
                        errorBanner(error)
                    }

                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "lock.shield.fill")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .padding(.top, 1)
                        Text("Encoded on-device (~6 KB of codec tokens) and synced across Web, iOS, and Android. Raw audio never leaves your device.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 4)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 16)
            }
            .background(Color(.systemGroupedBackground))
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Clone Voice")
            .navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .bottom) {
                bottomActionBar
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(cloning)
                        .accessibilityIdentifier("voice.clone.cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await encodeAndSave() }
                    } label: {
                        if cloning { ProgressView() } else { Text("Save") }
                    }
                    .disabled(!canSave)
                    .accessibilityIdentifier("voice.clone.save")
                }
                if focusedField != nil {
                    ToolbarItem(placement: .keyboard) {
                        HStack {
                            Spacer()
                            Button("Done") { focusedField = nil }
                        }
                    }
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
                Task { await Calls.unloadWhisper() }
            }
        }
    }

    // MARK: - Voice Sample Card

    private var sampleCard: some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .center) {
                    Text("VOICE SAMPLE")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .tracking(0.4)
                    Spacer()
                    sampleBadge
                }

                if recording {
                    recordingView
                } else if decodingFile {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Preparing audio clip…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
                } else if let clip {
                    loadedClipView(clip)
                } else {
                    emptySampleView
                }
            }
        }
    }

    @ViewBuilder
    private var sampleBadge: some View {
        if recording {
            HStack(spacing: 5) {
                Circle()
                    .fill(.red)
                    .frame(width: 7, height: 7)
                Text("REC · \(formatTime(recordingSeconds))")
                    .font(.caption2.weight(.semibold))
                    .monospacedDigit()
            }
            .foregroundStyle(.red)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Color.red.opacity(0.14), in: Capsule())
        } else if let clip {
            HStack(spacing: 4) {
                Image(systemName: "checkmark.circle.fill")
                Text("\(String(format: "%.1fs", clip.duration)) · Ready")
                    .monospacedDigit()
            }
            .font(.caption2.weight(.semibold))
            .foregroundStyle(.green)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Color.green.opacity(0.14), in: Capsule())
        } else {
            Text("\(VoiceCodec.minSeconds)–\(VoiceCodec.maxSeconds) sec")
                .font(.caption2.weight(.medium))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Color(.tertiarySystemFill), in: Capsule())
        }
    }

    private var emptySampleView: some View {
        VStack(spacing: 16) {
            VStack(spacing: 8) {
                ZStack {
                    Circle()
                        .fill(Color.dexAccent.opacity(0.12))
                        .frame(width: 56, height: 56)
                    Image(systemName: "waveform")
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(Color.dexAccent)
                }
                Text("Record or import clear speech")
                    .font(.headline)
                Text("3 to 20 seconds of natural talking with minimal background noise.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 4)

            HStack(spacing: 10) {
                Button {
                    focusedField = nil
                    Task { await toggleRecording() }
                } label: {
                    Label("Record", systemImage: "mic.fill")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                }
                .prominentButton()
                .controlSize(.large)
                .disabled(decodingFile || cloning)
                .accessibilityIdentifier("voice.clone.record")

                Button {
                    focusedField = nil
                    importingFile = true
                } label: {
                    Label("Import", systemImage: "arrow.up.doc")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                }
                .buttonStyle(.glass)
                .controlSize(.large)
                .disabled(recording || decodingFile || cloning)
                .accessibilityIdentifier("voice.clone.upload")
            }
        }
    }

    private var recordingView: some View {
        let reachedMin = recordingSeconds >= Double(VoiceCodec.minSeconds)
        let progress = min(1.0, recordingSeconds / Double(VoiceCodec.maxSeconds))
        let minRatio = Double(VoiceCodec.minSeconds) / Double(VoiceCodec.maxSeconds)

        return VStack(spacing: 14) {
            LiveWaveformBars(levels: liveLevels, tint: reachedMin ? .dexAccent : .red)
                .frame(height: 52)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color(.tertiarySystemFill).opacity(0.55), in: .rect(cornerRadius: 14, style: .continuous))

            VStack(spacing: 6) {
                HStack(alignment: .firstTextBaseline) {
                    Text(formatTime(recordingSeconds, tenths: true))
                        .font(.title3.weight(.semibold))
                        .monospacedDigit()
                    Text("/ \(formatTime(Double(VoiceCodec.maxSeconds)))")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                    Spacer()
                    Text(reachedMin ? "Ready — tap Stop anytime" : "Keep speaking (\(VoiceCodec.minSeconds)s min)")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(reachedMin ? .green : .secondary)
                }

                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color(.tertiarySystemFill))
                        Capsule()
                            .fill(reachedMin ? Color.green : Color.red)
                            .frame(width: max(6, geo.size.width * progress))
                        // Visual marker at the 3-second minimum threshold.
                        Rectangle()
                            .fill(Color(.label).opacity(0.35))
                            .frame(width: 2, height: 10)
                            .offset(x: geo.size.width * minRatio - 1)
                    }
                }
                .frame(height: 6)
            }

            HStack(spacing: 10) {
                Button {
                    cancelRecording()
                } label: {
                    Image(systemName: "xmark")
                        .font(.subheadline.weight(.semibold))
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(.glass)
                .accessibilityLabel("Cancel recording")

                Button {
                    stopRecording()
                } label: {
                    Label("Stop Recording", systemImage: "stop.fill")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                }
                .buttonStyle(.glassProminent)
                .tint(.red)
                .controlSize(.large)
                .accessibilityIdentifier("voice.clone.record")
            }
        }
    }

    private func loadedClipView(_ clip: DecodedVoiceClip) -> some View {
        VStack(spacing: 12) {
            HStack(spacing: 12) {
                Button {
                    togglePlayClip(clip)
                } label: {
                    Image(systemName: playingClip ? "stop.fill" : "play.fill")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Color.onAccent)
                        .frame(width: 42, height: 42)
                        .background(Color.dexAccent, in: Circle())
                        .contentTransition(.symbolEffect(.replace))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(playingClip ? "Stop preview" : "Play clip")

                VStack(alignment: .leading, spacing: 2) {
                    Text(clipName ?? "Voice sample")
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Text("\(String(format: "%.1f", clip.duration))s · 24 kHz mono")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                }

                Spacer()

                Menu {
                    Button {
                        Task { await toggleRecording() }
                    } label: {
                        Label("Record Again", systemImage: "mic.fill")
                    }
                    Button {
                        importingFile = true
                    } label: {
                        Label("Import Another File", systemImage: "arrow.up.doc")
                    }
                    Divider()
                    Button(role: .destructive) {
                        stopPlaying()
                        self.clip = nil
                        self.clipName = nil
                    } label: {
                        Label("Remove Clip", systemImage: "trash")
                    }
                } label: {
                    Text("Replace")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color(.tertiarySystemFill), in: Capsule())
                }
                .tint(.primary)
                .disabled(cloning || transcribing)
            }

            WaveformBars(peaks: clip.peaks)
                .frame(height: 44)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color(.tertiarySystemFill).opacity(0.55), in: .rect(cornerRadius: 12, style: .continuous))
        }
    }

    // MARK: - Transcript Card

    private var transcriptCard: some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    Text("TRANSCRIPT")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .tracking(0.4)
                    Spacer()

                    Menu {
                        ForEach(WhisperTask.allCases) { task in
                            Button {
                                whisperTask = task
                            } label: {
                                if whisperTask == task {
                                    Label(task.label, systemImage: "checkmark")
                                } else {
                                    Text(task.label)
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(whisperTask == .translate ? "Translate → EN" : "Transcribe")
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.caption2)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.primary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(Color(.tertiarySystemFill), in: Capsule())
                    }
                    .tint(.primary)
                    .disabled(transcribing || cloning)

                    Menu {
                        Button {
                            autoDetectLanguage = true
                        } label: {
                            if autoDetectLanguage {
                                Label("Auto-detect", systemImage: "checkmark")
                            } else {
                                Text("Auto-detect")
                            }
                        }
                        Divider()
                        ForEach(ReverbLanguage.allCases) { lang in
                            Button {
                                autoDetectLanguage = false
                                language = lang
                            } label: {
                                if !autoDetectLanguage && language == lang {
                                    Label(lang.label, systemImage: "checkmark")
                                } else {
                                    Text(lang.label)
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "globe")
                                .font(.caption2)
                            Text(autoDetectLanguage ? "Auto" : language.label)
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.caption2)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.primary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(Color(.tertiarySystemFill), in: Capsule())
                    }
                    .tint(.primary)
                    .disabled(transcribing || cloning)
                }

                TextField(
                    "Transcript",
                    text: $transcript,
                    prompt: Text("Exact words spoken in the clip…"),
                    axis: .vertical
                )
                .lineLimit(3...7)
                .focused($focusedField, equals: .transcript)
                .disabled(cloning)
                .padding(12)
                .background(Color(.tertiarySystemFill).opacity(0.55), in: .rect(cornerRadius: 12, style: .continuous))
                .accessibilityIdentifier("voice.clone.transcript")

                VStack(spacing: 8) {
                    Button {
                        focusedField = nil
                        Task { await runWhisper() }
                    } label: {
                        HStack(spacing: 8) {
                            if transcribing {
                                ProgressView().controlSize(.small)
                                Text(whisperStatusLabel)
                            } else {
                                Image(systemName: "waveform.badge.magnifyingglass")
                                Text(whisperButtonLabel)
                            }
                        }
                        .font(.subheadline.weight(.medium))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 2)
                    }
                    .buttonStyle(.glass)
                    .disabled(clip == nil || transcribing || cloning)
                    .accessibilityIdentifier("voice.clone.transcribe")

                    if transcribing, let p = transcribeProgress, p < 0.99 {
                        ProgressView(value: p)
                            .tint(Color.dexAccent)
                    }
                }

                Text("Verify the transcript matches the recording word-for-word. Whisper downloads on demand on first use.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var whisperButtonLabel: String {
        if whisperTask == .translate { return "Translate to English with Whisper" }
        return transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "Auto-Transcribe with Whisper"
            : "Re-transcribe with Whisper"
    }

    private var whisperStatusLabel: String {
        if let p = transcribeProgress, p < 0.85 {
            return "Downloading Whisper… \(Int((p / 0.85 * 100).rounded()))%"
        }
        return whisperTask == .translate ? "Translating with Whisper…" : "Transcribing with Whisper…"
    }

    // MARK: - Voice Name Card

    private var nameCard: some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 10) {
                Text("VOICE NAME")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .tracking(0.4)

                HStack(spacing: 10) {
                    Image(systemName: "person.wave.2")
                        .foregroundStyle(.secondary)
                    TextField("Voice name", text: $name, prompt: Text("e.g. Josh, Studio Narrator"))
                        .focused($focusedField, equals: .name)
                        .disabled(cloning)
                        .submitLabel(.done)
                        .onSubmit { focusedField = nil }
                        .accessibilityIdentifier("voice.clone.name")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 11)
                .background(Color(.tertiarySystemFill).opacity(0.55), in: .rect(cornerRadius: 12, style: .continuous))
            }
        }
    }

    // MARK: - Progress, Error & Bottom CTA

    private func encodingCard(progress: Double) -> some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(progress < 0.9 ? "Downloading voice encoder…" : (progress < 0.98 ? "Encoding voice on-device…" : "Saving voice…"))
                        .font(.subheadline.weight(.medium))
                    Spacer()
                    Text("\(Int((progress * 100).rounded()))%")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                }
                ProgressView(value: progress)
                    .tint(Color.dexAccent)
            }
        }
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.red)
                .padding(.top, 1)
            Text(message)
                .font(.footnote)
                .foregroundStyle(.red)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(14)
        .background(Color.red.opacity(0.11), in: .rect(cornerRadius: 16, style: .continuous))
    }

    private var bottomActionBar: some View {
        Button {
            focusedField = nil
            Task { await encodeAndSave() }
        } label: {
            HStack(spacing: 8) {
                if cloning {
                    ProgressView().controlSize(.small)
                    if let p = cloneProgress {
                        Text(p < 0.9 ? "Downloading Encoder… \(Int((p * 100).rounded()))%" : "Encoding Voice…")
                    } else {
                        Text("Encoding Voice…")
                    }
                } else {
                    Image(systemName: "sparkles")
                    Text("Clone & Save Voice")
                }
            }
            .font(.headline)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
        }
        .buttonStyle(.glassProminent)
        .foregroundStyle(canSave ? Color.onAccent : Color.secondary)
        .controlSize(.large)
        .disabled(!canSave)
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 12)
        .background(
            LinearGradient(
                colors: [Color(.systemGroupedBackground).opacity(0), Color(.systemGroupedBackground).opacity(0.92), Color(.systemGroupedBackground)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: .bottom)
        )
    }

    // MARK: - Actions

    private func formatTime(_ seconds: Double, tenths: Bool = false) -> String {
        let clamped = max(0, seconds)
        let mins = Int(clamped) / 60
        let secs = clamped.truncatingRemainder(dividingBy: 60)
        if tenths {
            return String(format: "%d:%04.1f", mins, secs)
        }
        return String(format: "%d:%02d", mins, Int(secs.rounded(.down)))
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
                    .replacingOccurrences(of: "_", with: " ")
                    .replacingOccurrences(of: "-", with: " ")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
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
            liveLevels = Array(repeating: 0.08, count: 36)
            let rec = try MicClipRecorder(
                onTick: { seconds, level in
                    Task { @MainActor in
                        recordingSeconds = seconds
                        liveLevels.append(level)
                        if liveLevels.count > 36 { liveLevels.removeFirst(liveLevels.count - 36) }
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

    private func cancelRecording() {
        recording = false
        recorder?.cancel()
        recorder = nil
        liveLevels = []
        recordingSeconds = 0
    }

    private func stopRecording() {
        recording = false
        liveLevels = []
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
            // Free any resident Reverb TTS model before loading Whisper so peak memory stays low on iPhone.
            await Calls.unloadReverb()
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
            autoDetectLanguage = false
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
            // Free Whisper and any loaded TTS model before running the codec encoder so only one model is in RAM.
            await Calls.unloadAll()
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
            HStack(alignment: .center, spacing: 2.5) {
                ForEach(Array(peaks.enumerated()), id: \.offset) { _, peak in
                    Capsule()
                        .fill(Color.dexAccent.opacity(0.8))
                        .frame(maxWidth: .infinity)
                        .frame(height: max(4, CGFloat(peak) * geo.size.height))
                }
            }
            .frame(maxHeight: .infinity)
        }
    }
}

private struct LiveWaveformBars: View {
    let levels: [Float]
    let tint: Color

    var body: some View {
        GeometryReader { geo in
            HStack(alignment: .center, spacing: 3) {
                ForEach(Array(levels.enumerated()), id: \.offset) { _, level in
                    Capsule()
                        .fill(tint.opacity(0.85))
                        .frame(maxWidth: .infinity)
                        .frame(height: max(4, CGFloat(level) * geo.size.height))
                        .animation(.linear(duration: 0.08), value: level)
                }
            }
            .frame(maxHeight: .infinity)
        }
    }
}

/// Records up to 20 seconds of mono 24 kHz linear PCM WAV audio to a temporary file with live input metering.
private final class MicClipRecorder: @unchecked Sendable {
    private let url: URL
    private let recorder: AVAudioRecorder
    private let onTick: @Sendable (Double, Float) -> Void
    private var timer: Timer?
    private var startedAt: Date?

    init(onTick: @escaping @Sendable (Double, Float) -> Void) throws {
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
        self.recorder.isMeteringEnabled = true
    }

    func start() throws {
        recorder.prepareToRecord()
        guard recorder.record() else { throw VoiceError("Couldn't start microphone recording.") }
        startedAt = Date()
        let onTick = onTick
        timer = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: true) { [weak self] _ in
            guard let self, let startedAt = self.startedAt else { return }
            self.recorder.updateMeters()
            let db = self.recorder.averagePower(forChannel: 0)
            let normalized = max(0.08, min(1.0, (db + 50.0) / 50.0))
            onTick(Date().timeIntervalSince(startedAt), normalized)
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
