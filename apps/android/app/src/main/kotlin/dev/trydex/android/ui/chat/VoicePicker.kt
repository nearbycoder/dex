package dev.trydex.android.ui.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.trydex.android.ui.LocalApp
import dev.trydex.android.ui.components.ErrorText
import dev.trydex.android.ui.components.rememberConfirm
import dev.trydex.core.model.CustomVoiceSummary
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.Voice
import dev.trydex.core.voice.sayOnce
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * Reusable Reverb-TTS voice picker shared across Sidekicks, Agents, and Default Voice settings:
 * - Optional "Default" choice (for agents and settings)
 * - Synced "My Cloned Voices" with tap-to-preview, delete, and a "Clone a voice…" CTA
 * - Language filter chips (7 languages + All) + all 16 Reverb-TTS built-in preset voices with tap-to-preview & download %
 */
@Composable
fun VoicePicker(
    selected: Voice?,
    customVoices: List<CustomVoiceSummary>,
    line: String,
    onPick: (Voice?) -> Unit,
    modifier: Modifier = Modifier,
    allowDefault: Boolean = false,
    defaultLabel: String = "Use default voice",
    onDeleteCustom: (suspend (CustomVoiceSummary) -> Unit)? = null,
) {
    val app = LocalApp.current
    val devices = app.graph.voice
    val api = app.graph.repository.api
    val scope = rememberCoroutineScope()
    val confirm = rememberConfirm()

    var playing by remember { mutableStateOf<Pair<Voice, Job>?>(null) }
    var progress by remember { mutableStateOf<Float?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var showCloneSheet by remember { mutableStateOf(false) }

    // Default to the selected preset's language (English by default) so the list stays scannable, with one-tap access to all 7 languages.
    var filterLang by remember { mutableStateOf<ReverbLanguage?>(selected?.presetInfo?.language ?: ReverbLanguage.En) }

    DisposableEffect(Unit) {
        onDispose { playing?.second?.cancel() }
    }

    fun play(voice: Voice, language: ReverbLanguage? = null, updatedAt: Long? = null) {
        playing?.second?.cancel()
        error = null
        progress = null
        val job = scope.launch {
            try {
                sayOnce(
                    speech = devices.speech,
                    player = devices.player(preview = true),
                    text = line,
                    voice = voice,
                    language = language,
                    updatedAt = updatedAt,
                ) { fraction -> progress = fraction }
            } catch (cause: CancellationException) {
                throw cause
            } catch (cause: Exception) {
                error = cause.message ?: "Their voice isn't available right now."
            }
        }
        playing = voice to job
        job.invokeOnCompletion { if (playing?.second == job) playing = null }
    }

    Column(modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (allowDefault) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .selectable(selected = selected == null, role = Role.RadioButton) {
                        playing?.second?.cancel()
                        onPick(null)
                    }
                    .testTag("voice-default"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(selected = selected == null, onClick = null)
                Text(defaultLabel, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(start = 12.dp).weight(1f))
            }
        }

        // My Cloned Voices + Clone a Voice button
        if (customVoices.isNotEmpty()) {
            Text(
                "My cloned voices",
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 4.dp),
            )
            customVoices.forEach { cv ->
                val voice = cv.voice
                val busy = playing?.first == voice
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp)
                        .selectable(selected = voice == selected, role = Role.RadioButton) {
                            onPick(voice)
                            if (busy) playing?.second?.cancel() else play(voice, cv.language, cv.updatedAt)
                        }
                        .testTag("voice-${voice.id}"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RadioButton(selected = voice == selected, onClick = null)
                    Column(Modifier.padding(start = 12.dp).weight(1f)) {
                        Text(cv.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            "${cv.language.label} · ${"%.1f".format(cv.duration)}s",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    val percent = progress?.takeIf { busy && it < 1f }
                    if (percent != null) {
                        Text("${(percent * 100).roundToInt()}%", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Icon(
                        if (busy) Icons.Rounded.Stop else Icons.AutoMirrored.Rounded.VolumeUp,
                        contentDescription = if (busy) "Stop" else "Hear ${cv.name}",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(start = 8.dp).size(20.dp),
                    )
                    IconButton(
                        onClick = {
                            confirm.ask(
                                "Delete “${cv.name}”?",
                                "Sidekicks or agents using this voice will fall back to a default voice.",
                            ) {
                                scope.launch {
                                    runCatching {
                                        if (onDeleteCustom != null) onDeleteCustom(cv) else api.deleteVoice(cv.id)
                                    }.onSuccess {
                                        if (selected == voice) onPick(if (allowDefault) null else Voice.EN_FEMALE_NARRATOR)
                                    }.onFailure {
                                        error = it.message ?: "Couldn't delete that voice."
                                    }
                                }
                            }
                        },
                        modifier = Modifier.size(36.dp).testTag("voice-delete-${cv.id}"),
                    ) {
                        Icon(
                            Icons.Outlined.DeleteOutline,
                            contentDescription = "Delete ${cv.name}",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }

        FilledTonalButton(
            onClick = { showCloneSheet = true },
            modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag("voice-clone-open"),
        ) {
            Icon(Icons.Rounded.GraphicEq, contentDescription = null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
            Text("Clone a voice…")
        }

        HorizontalDivider(Modifier.padding(vertical = 4.dp))

        // Language filter chips for built-in Reverb-TTS presets
        FlowRow(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            FilterChip(
                selected = filterLang == null,
                onClick = { filterLang = null },
                label = { Text("All (${Voice.PRESETS.size})") },
                modifier = Modifier.testTag("voice-lang-all"),
            )
            ReverbLanguage.entries.forEach { lang ->
                FilterChip(
                    selected = filterLang == lang,
                    onClick = { filterLang = lang },
                    label = { Text(lang.label) },
                    modifier = Modifier.testTag("voice-lang-${lang.id}"),
                )
            }
        }

        val presets = remember(filterLang) {
            if (filterLang == null) Voice.PRESETS else Voice.PRESETS.filter { it.language == filterLang }
        }
        presets.forEach { preset ->
            val voice = preset.voice
            val busy = playing?.first == voice
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .selectable(selected = voice == selected, role = Role.RadioButton) {
                        onPick(voice)
                        if (busy) playing?.second?.cancel() else play(voice, preset.language)
                    }
                    .testTag("voice-${voice.id}"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(selected = voice == selected, onClick = null)
                Column(Modifier.padding(start = 12.dp).weight(1f)) {
                    Text(preset.label, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        "${preset.style} · ${preset.language.label}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                val percent = progress?.takeIf { busy && it < 1f }
                if (percent != null) {
                    Text("${(percent * 100).roundToInt()}%", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Icon(
                    if (busy) Icons.Rounded.Stop else Icons.AutoMirrored.Rounded.VolumeUp,
                    contentDescription = if (busy) "Stop" else "Hear ${preset.label}",
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(start = 8.dp).size(20.dp),
                )
            }
        }

        error?.let { ErrorText(it, Modifier.padding(top = 4.dp).testTag("voice-error")) }
    }

    if (showCloneSheet) {
        CloneVoiceSheet(
            onDismiss = { showCloneSheet = false },
            onSaved = { saved ->
                onPick(saved.voice)
                play(saved.voice, saved.language, saved.updatedAt)
            },
        )
    }
}
