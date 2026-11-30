import DexCore
import SwiftUI

/// Hosts `VoicePickerSection`'s modal sheets and confirmation dialogs at the outer `Form` level.
/// Presenting `.sheet` or `.confirmationDialog` directly on a `Section` inside a `Form` causes SwiftUI
/// to attach the presentation to every row in the section, which immediately dismisses the sheet on open.
@MainActor
@Observable
final class VoicePickerPresenter {
    struct CloneRequest: Identifiable {
        let id = UUID()
        let onSaved: (CustomVoiceSummary) -> Void
    }

    struct DeleteRequest: Identifiable {
        let id: String
        let voice: CustomVoiceSummary
        let onDeleted: () -> Void

        init(voice: CustomVoiceSummary, onDeleted: @escaping () -> Void) {
            self.id = voice.id
            self.voice = voice
            self.onDeleted = onDeleted
        }
    }

    var cloneRequest: CloneRequest?
    var deleteRequest: DeleteRequest?
}

private struct VoicePickerPresentationsModifier: ViewModifier {
    @Environment(DexClient.self) private var client
    @State private var presenter = VoicePickerPresenter()

    func body(content: Content) -> some View {
        content
            .environment(presenter)
            .sheet(item: $presenter.cloneRequest) { request in
                CloneVoiceSheet { created in
                    request.onSaved(created)
                }
                .tint(.dexAccent)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
            }
            .confirmationDialog(
                "Delete “\(presenter.deleteRequest?.voice.name ?? "")”?",
                isPresented: Binding(
                    get: { presenter.deleteRequest != nil },
                    set: { if !$0 { presenter.deleteRequest = nil } }
                ),
                titleVisibility: .visible,
                presenting: presenter.deleteRequest
            ) { request in
                Button("Delete Voice", role: .destructive) {
                    request.onDeleted()
                    client.perform { try await client.deleteVoice(request.voice.id) }
                }
            } message: { _ in
                Text("Any sidekick or agent using this cloned voice will fall back to a default voice.")
            }
    }
}

extension View {
    /// Attaches the sheet and delete-confirmation hosts required by any `VoicePickerSection` inside this `Form`.
    func voicePickerPresentations() -> some View {
        modifier(VoicePickerPresentationsModifier())
    }
}

/// Reusable Voice Picker Form section backed by Reverb-TTS (16 multilingual presets + user-cloned voices).
/// Allows one-tap preview (lazy model download with progress), language filtering, cloning a new voice via
/// `CloneVoiceSheet`, and deleting custom voices.
struct VoicePickerSection: View {
    @Environment(DexClient.self) private var client
    @Environment(VoicePickerPresenter.self) private var presenter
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
                    HStack(spacing: 12) {
                        Image(systemName: "sparkles")
                            .foregroundStyle(.secondary)
                            .frame(width: 24)
                        VStack(alignment: .leading, spacing: 2) {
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
                Button {
                    pick(option)
                    if busy { preview.stop() } else { preview.play(sampleLine, in: option, client: client) }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: busy ? "stop.fill" : "waveform")
                            .foregroundStyle(Color.dexAccent)
                            .frame(width: 24)
                            .contentTransition(.symbolEffect(.replace))
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(custom.name).foregroundStyle(.primary)
                                Tag(text: "Cloned", color: .dexAccent)
                            }
                            Text("\(custom.language.label) · \(String(format: "%.1fs", custom.duration))")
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
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) { requestDelete(custom) } label: {
                        Label("Delete", systemImage: "trash")
                    }
                }
                .contextMenu {
                    Button(role: .destructive) { requestDelete(custom) } label: {
                        Label("Delete Cloned Voice", systemImage: "trash")
                    }
                }
            }

            // Clone a new voice CTA
            Button {
                preview.stop()
                presenter.cloneRequest = .init { created in
                    pick(created.voice)
                }
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "waveform.badge.plus")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Color.dexAccent)
                        .frame(width: 28, height: 28)
                        .background(Color.dexAccent.opacity(0.14), in: Circle())
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Clone a Voice")
                            .foregroundStyle(.primary)
                            .fontWeight(.medium)
                        Text("Record or import 3–20s audio")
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
            .tint(.primary)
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
                    .padding(.horizontal, 16)
                    .padding(.vertical, 6)
                }
                .listRowInsets(EdgeInsets(top: 2, leading: 0, bottom: 2, trailing: 0))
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
                    HStack(spacing: 12) {
                        Image(systemName: busy ? "stop.fill" : "speaker.wave.2")
                            .foregroundStyle(busy ? Color.dexAccent : .secondary)
                            .frame(width: 24)
                            .contentTransition(.symbolEffect(.replace))
                        VStack(alignment: .leading, spacing: 2) {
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
    }

    private func requestDelete(_ custom: CustomVoiceSummary) {
        presenter.deleteRequest = .init(voice: custom) {
            if selected?.rawValue == custom.id { pick(nil) }
        }
    }

    private func languageChip(label: String, lang: ReverbLanguage?) -> some View {
        let active = languageFilter == lang
        return Button {
            languageFilter = lang
        } label: {
            Text(label)
                .font(.caption.weight(active ? .semibold : .medium))
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(active ? Color.dexAccent : Color(.tertiarySystemFill), in: Capsule())
                .foregroundStyle(active ? Color.onAccent : .primary)
        }
        .buttonStyle(.plain)
    }
}
