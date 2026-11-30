import DexCore
import SwiftUI

/// Reusable Voice Picker Form section backed by Reverb-TTS (16 multilingual presets + user-cloned voices).
/// Allows one-tap preview (lazy model download with progress), language filtering, cloning a new voice via
/// `CloneVoiceSheet`, and deleting custom voices.
struct VoicePickerSection: View {
    @Environment(DexClient.self) private var client
    let selected: Voice?
    /// Resolved voice shown as active when `selected == nil` (e.g. sidekick id fallback).
    let effectiveVoice: Voice
    let sampleLine: String
    /// When true, displays an explicit "Default" option that clears the stored override (`nil`).
    var allowDefault = false
    var defaultLabel = "Automatic"
    var idPrefix = "character.voice"
    var footer = "Powered by on-device Reverb-TTS. Voices download on demand. Tap any voice to hear a preview."
    let pick: (Voice?) -> Void

    @State private var preview = VoicePreview()
    @State private var languageFilter: ReverbLanguage? = .en
    @State private var showAllLanguages = false
    @State private var showCloneSheet = false
    @State private var deletingVoice: CustomVoiceSummary?

    private var customVoices: [CustomVoiceSummary] { client.state?.voices ?? [] }

    private var visiblePresets: [PresetVoiceInfo] {
        if showAllLanguages {
            guard let languageFilter else { return Voice.presets }
            return Voice.presets.filter { $0.language == languageFilter }
        }
        // Keep the form compact by default: show English presets (or the selected preset's language) plus a toggle for all 7 languages.
        let lang = effectiveVoice.presetInfo?.language ?? .en
        return Voice.presets.filter { $0.language == lang }
    }

    var body: some View {
        Section {
            if allowDefault {
                Button {
                    preview.stop()
                    pick(nil)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "sparkles")
                            .foregroundStyle(.secondary)
                            .frame(width: 22)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(defaultLabel).foregroundStyle(.primary)
                            Text("Uses \(effectiveVoice.label(customVoices: customVoices))")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if selected == nil {
                            Image(systemName: "checkmark")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(Color.dexAccent)
                        }
                    }
                    .contentShape(.rect)
                }
                .tint(.primary)
                .accessibilityIdentifier("\(idPrefix).default")
            }

            // My Cloned Voices
            ForEach(customVoices) { custom in
                let option = custom.voice
                let isSelected = (selected ?? effectiveVoice) == option && (!allowDefault || selected != nil)
                let busy = preview.speaking == option
                HStack(spacing: 10) {
                    Button {
                        pick(option)
                        if busy { preview.stop() } else { preview.play(sampleLine, in: option, client: client) }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: busy ? "stop.fill" : "waveform")
                                .foregroundStyle(busy ? Color.dexAccent : .purple)
                                .frame(width: 22)
                                .contentTransition(.symbolEffect(.replace))
                            VStack(alignment: .leading, spacing: 1) {
                                Text(custom.name).foregroundStyle(.primary)
                                Text("Cloned · \(custom.language.label) · \(String(format: "%.1fs", custom.duration))")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            if busy, let progress = preview.progress {
                                Text("\(Int((progress * 100).rounded()))%")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .monospacedDigit()
                            }
                            if isSelected {
                                Image(systemName: "checkmark")
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(Color.dexAccent)
                            }
                        }
                        .contentShape(.rect)
                    }
                    .tint(.primary)
                    .accessibilityLabel(custom.name)
                    .accessibilityValue(busy ? "Playing" : "")
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                    .accessibilityIdentifier("\(idPrefix).\(custom.id)")
                }
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) { deletingVoice = custom } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
                .contextMenu {
                    Button(role: .destructive) { deletingVoice = custom } label: {
                        Label("Delete Cloned Voice", systemImage: "trash")
                    }
                }
            }

            // Clone a new voice CTA
            Button {
                preview.stop()
                showCloneSheet = true
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "mic.badge.plus")
                        .foregroundStyle(Color.dexAccent)
                        .frame(width: 22)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Clone a Voice…")
                            .foregroundStyle(Color.dexAccent)
                            .fontWeight(.medium)
                        Text("Upload or record 3–20s audio, auto-transcribed with Whisper")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .contentShape(.rect)
            }
            .accessibilityIdentifier("\(idPrefix).clone")

            // Language filter strip when expanded
            if showAllLanguages {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        languageChip(label: "All", lang: nil)
                        ForEach(ReverbLanguage.allCases) { lang in
                            languageChip(label: lang.label, lang: lang)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }

            // Reverb preset voices
            ForEach(visiblePresets) { preset in
                let option = preset.voice
                let isSelected = (selected ?? effectiveVoice) == option && (!allowDefault || selected != nil)
                let busy = preview.speaking == option
                Button {
                    pick(option)
                    if busy { preview.stop() } else { preview.play(sampleLine, in: option, client: client) }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: busy ? "stop.fill" : "speaker.wave.2")
                            .foregroundStyle(busy ? Color.dexAccent : .secondary)
                            .frame(width: 22)
                            .contentTransition(.symbolEffect(.replace))
                        VStack(alignment: .leading, spacing: 1) {
                            Text(preset.label).foregroundStyle(.primary)
                            Text("\(preset.language.label) · \(preset.style)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if busy, let progress = preview.progress {
                            Text("\(Int((progress * 100).rounded()))%")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .monospacedDigit()
                        }
                        if isSelected {
                            Image(systemName: "checkmark")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(Color.dexAccent)
                        }
                    }
                    .contentShape(.rect)
                }
                .tint(.primary)
                .accessibilityLabel(preset.label)
                .accessibilityValue(busy ? "Playing" : "")
                .accessibilityHint(busy ? "Stops it" : "Picks it and plays a preview")
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier("\(idPrefix).\(preset.id)")
            }

            Button {
                withAnimation {
                    showAllLanguages.toggle()
                    if showAllLanguages { languageFilter = nil }
                }
            } label: {
                HStack {
                    Text(showAllLanguages ? "Show Fewer Voices" : "More Languages (\(Voice.presets.count) Reverb Voices)")
                        .font(.subheadline)
                    Spacer()
                    Image(systemName: showAllLanguages ? "chevron.up" : "chevron.down")
                        .font(.caption)
                }
                .foregroundStyle(.secondary)
            }
            .accessibilityIdentifier("\(idPrefix).moreLanguages")

            if let error = preview.error {
                FieldProblem(text: error)
            }
        } header: {
            Text("Voice")
        } footer: {
            Text(footer)
        }
        .onDisappear { preview.stop() }
        .sheet(isPresented: $showCloneSheet) {
            CloneVoiceSheet { created in
                pick(created.voice)
            }
            .presentationDetents([.large])
        }
        .confirmationDialog(
            "Delete “\(deletingVoice?.name ?? "")”?",
            isPresented: Binding(get: { deletingVoice != nil }, set: { if !$0 { deletingVoice = nil } }),
            titleVisibility: .visible,
            presenting: deletingVoice
        ) { voice in
            Button("Delete Voice", role: .destructive) {
                if selected?.rawValue == voice.id { pick(nil) }
                client.perform { try await client.deleteVoice(voice.id) }
            }
        } message: { _ in
            Text("Any sidekick or agent using this cloned voice will fall back to a default voice.")
        }
    }

    private func languageChip(label: String, lang: ReverbLanguage?) -> some View {
        let active = languageFilter == lang
        return Button {
            languageFilter = lang
        } label: {
            Text(label)
                .font(.caption.weight(active ? .semibold : .regular))
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(active ? Color.dexAccent : Color(.tertiarySystemFill), in: Capsule())
                .foregroundStyle(active ? .white : .primary)
        }
        .buttonStyle(.plain)
    }
}
