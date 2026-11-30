package dev.trydex.android.ui.chat

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import dev.trydex.android.ui.LocalApp
import dev.trydex.android.ui.components.ErrorText
import dev.trydex.android.voice.AndroidAudioDecoder
import dev.trydex.android.voice.DecodedVoiceClip
import dev.trydex.android.voice.VoiceClipRecorder
import dev.trydex.core.model.CustomVoiceDraft
import dev.trydex.core.model.CustomVoiceSummary
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.VoiceCodec
import dev.trydex.core.model.WhisperTask
import dev.trydex.core.voice.CallPlayer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt

/**
 * Bottom sheet for zero-shot voice cloning on Android:
 * 1. Upload a 3-20 s audio file (MP3, M4A, WAV, FLAC, OGG) or record live from the microphone.
 * 2. Optionally transcribe or translate into English on-device with Whisper (`whisper-base`, downloaded lazily).
 * 3. Encode into compact `[8, frames]` Higgs Audio v2 codec codes on-device (encoder downloaded lazily) and sync via DexAgent.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CloneVoiceSheet(
    onDismiss: () -> Unit,
    onSaved: (CustomVoiceSummary) -> Unit,
) {
    val app = LocalApp.current
    val context = LocalContext.current
    val devices = app.graph.voice
    val api = app.graph.repository.api
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var clip by remember { mutableStateOf<DecodedVoiceClip?>(null) }
    var clipLabel by remember { mutableStateOf<String?>(null) }
    var decoding by remember { mutableStateOf(false) }

    val recorder = remember { VoiceClipRecorder() }
    var recording by remember { mutableStateOf(false) }
    var recordSeconds by remember { mutableDoubleStateOf(0.0) }
    var recordLevel by remember { mutableFloatStateOf(0f) }

    var previewPlayer by remember { mutableStateOf<CallPlayer?>(null) }
    var playingPreview by remember { mutableStateOf(false) }

    var name by remember { mutableStateOf("") }
    var language by remember { mutableStateOf(ReverbLanguage.En) }
    var transcript by remember { mutableStateOf("") }
    var whisperTask by remember { mutableStateOf(WhisperTask.Transcribe) }
    var transcribing by remember { mutableStateOf(false) }
    var transcribeProgress by remember { mutableFloatStateOf(0f) }

    var cloning by remember { mutableStateOf(false) }
    var cloneProgress by remember { mutableFloatStateOf(0f) }
    var error by remember { mutableStateOf<String?>(null) }

    fun stopPreview() {
        previewPlayer?.stop()
        previewPlayer?.close()
        previewPlayer = null
        playingPreview = false
    }

    fun finishRecording(pcm: FloatArray) {
        recording = false
        recordLevel = 0f
        error = null
        runCatching { AndroidAudioDecoder.fromPcm24k(pcm) }
            .onSuccess { decoded ->
                clip = decoded
                clipLabel = "Recorded clip"
                if (name.isBlank()) name = "My Voice"
            }
            .onFailure { error = it.message ?: "Recording is too short (at least ${VoiceCodec.MIN_SECONDS} s)." }
    }

    fun beginRecording() {
        stopPreview()
        error = null
        clip = null
        recordSeconds = 0.0
        recordLevel = 0f
        runCatching {
            recorder.start(
                onProgress = { secs, level ->
                    scope.launch(Dispatchers.Main) {
                        recordSeconds = secs
                        recordLevel = level
                    }
                },
                onAutoStop = { pcm ->
                    scope.launch(Dispatchers.Main) { finishRecording(pcm) }
                },
            )
            recording = true
        }.onFailure {
            recording = false
            error = it.message ?: "Couldn't start recording."
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            recorder.cancel()
            stopPreview()
        }
    }

    val micPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) beginRecording() else error = "Microphone permission is needed to record a voice clip."
    }

    val audioPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        stopPreview()
        error = null
        decoding = true
        scope.launch {
            runCatching { AndroidAudioDecoder.decodeUri(context, uri) }
                .onSuccess { decoded ->
                    clip = decoded
                    val fileName = runCatching {
                        context.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                            if (c.moveToFirst()) c.getString(0) else null
                        }
                    }.getOrNull()
                    clipLabel = fileName ?: "Uploaded audio"
                    if (name.isBlank()) {
                        name = fileName?.substringBeforeLast('.')?.trim()?.take(VoiceCodec.MAX_NAME_CHARS).orEmpty().ifEmpty { "Cloned Voice" }
                    }
                }
                .onFailure { error = it.message ?: "Couldn't decode that audio file." }
            decoding = false
        }
    }

    fun togglePreview() {
        val currentClip = clip ?: return
        if (playingPreview) {
            stopPreview()
            return
        }
        val player = devices.player(preview = true)
        previewPlayer = player
        playingPreview = true
        player.onIdle = {
            scope.launch(Dispatchers.Main) {
                if (previewPlayer === player) stopPreview()
            }
        }
        player.play(currentClip.samples24k)
    }

    fun runWhisper() {
        val currentClip = clip ?: return
        if (transcribing || cloning) return
        error = null
        transcribing = true
        transcribeProgress = 0f
        scope.launch {
            try {
                val res = devices.transcriber.transcribe(
                    samples16k = currentClip.samples16k,
                    language = null,
                    task = whisperTask,
                ) { frac ->
                    scope.launch(Dispatchers.Main) { transcribeProgress = frac }
                }
                transcript = res.text
                language = res.language
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.message ?: "Whisper transcription failed."
            } finally {
                transcribing = false
            }
        }
    }

    fun cloneAndSave() {
        val currentClip = clip ?: return
        val cleanName = name.trim().take(VoiceCodec.MAX_NAME_CHARS)
        val cleanTranscript = transcript.trim().take(VoiceCodec.MAX_TRANSCRIPT_CHARS)
        if (cleanName.isEmpty()) {
            error = "Give the voice a name."
            return
        }
        if (cleanTranscript.isEmpty()) {
            error = "Enter or transcribe what is spoken in the clip."
            return
        }
        if (cloning || transcribing) return
        stopPreview()
        error = null
        cloning = true
        cloneProgress = 0f
        scope.launch {
            try {
                val encoded = devices.cloner.cloneVoice(
                    samples24k = currentClip.samples24k,
                    transcript = cleanTranscript,
                    language = language,
                ) { frac ->
                    scope.launch(Dispatchers.Main) { cloneProgress = frac }
                }
                val saved = api.saveVoice(
                    CustomVoiceDraft(
                        name = cleanName,
                        language = encoded.language,
                        transcript = encoded.transcript,
                        frames = encoded.frames,
                        speechFrames = encoded.speechFrames,
                        codesB64 = encoded.codesB64,
                    ),
                )
                onSaved(saved)
                onDismiss()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.message ?: "Couldn't clone that voice."
            } finally {
                cloning = false
            }
        }
    }

    val busy = decoding || recording || transcribing || cloning

    ModalBottomSheet(
        onDismissRequest = { if (!cloning) onDismiss() },
        sheetState = sheetState,
        modifier = Modifier.testTag("clone-voice-sheet"),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.weight(1f)) {
                    Text("Clone a voice", style = MaterialTheme.typography.titleLarge)
                    Text(
                        "Upload or record 3–20 seconds of clear speech. Processed on-device and synced across all your Dex devices.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                IconButton(onClick = onDismiss, enabled = !cloning) {
                    Icon(Icons.Rounded.Close, contentDescription = "Close")
                }
            }

            // 1. Audio source: upload or record
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                OutlinedButton(
                    onClick = { audioPicker.launch(arrayOf("audio/*")) },
                    enabled = !busy,
                    modifier = Modifier.weight(1f).testTag("clone-voice-upload"),
                ) {
                    Icon(Icons.Rounded.UploadFile, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Upload audio")
                }
                if (recording) {
                    Button(
                        onClick = {
                            scope.launch {
                                val pcm = withContext(Dispatchers.IO) { recorder.stop() }
                                finishRecording(pcm)
                            }
                        },
                        modifier = Modifier.weight(1f).testTag("clone-voice-stop-record"),
                    ) {
                        Icon(Icons.Rounded.Stop, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Stop (${"%.1f".format(recordSeconds)}s)")
                    }
                } else {
                    FilledTonalButton(
                        onClick = {
                            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                                beginRecording()
                            } else {
                                micPermission.launch(Manifest.permission.RECORD_AUDIO)
                            }
                        },
                        enabled = !busy,
                        modifier = Modifier.weight(1f).testTag("clone-voice-record"),
                    ) {
                        Icon(Icons.Rounded.Mic, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Record")
                    }
                }
            }

            if (recording) {
                LinearProgressIndicator(
                    progress = { (recordSeconds / VoiceCodec.MAX_SECONDS.toDouble()).toFloat().coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    "Recording… speak naturally for 3–20 seconds (${"%.1f".format(recordSeconds)} / ${VoiceCodec.MAX_SECONDS}s)",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                )
            }

            if (decoding) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    Text("Decoding audio…", style = MaterialTheme.typography.bodySmall)
                }
            }

            clip?.let { activeClip ->
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            IconButton(onClick = ::togglePreview, modifier = Modifier.size(36.dp)) {
                                Icon(
                                    if (playingPreview) Icons.Rounded.Stop else Icons.Rounded.PlayArrow,
                                    contentDescription = if (playingPreview) "Stop preview" else "Play preview",
                                )
                            }
                            Column(Modifier.weight(1f).padding(start = 4.dp)) {
                                Text(clipLabel ?: "Audio clip", style = MaterialTheme.typography.bodyMedium)
                                Text("${"%.1f".format(activeClip.duration)} s · 24 kHz ready", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            TextButton(
                                onClick = {
                                    stopPreview()
                                    clip = null
                                    clipLabel = null
                                },
                                enabled = !busy,
                            ) {
                                Text("Clear")
                            }
                        }
                        val barColor = MaterialTheme.colorScheme.primary
                        Canvas(Modifier.fillMaxWidth().height(36.dp)) {
                            val bars = activeClip.peaks.size
                            if (bars > 0) {
                                val slotW = size.width / bars
                                val barW = (slotW * 0.62f).coerceAtLeast(2f)
                                val midY = size.height / 2f
                                for (i in 0 until bars) {
                                    val h = (activeClip.peaks[i] * size.height * 0.9f).coerceAtLeast(3f)
                                    drawRoundRect(
                                        color = barColor,
                                        topLeft = Offset(i * slotW + (slotW - barW) / 2f, midY - h / 2f),
                                        size = Size(barW, h),
                                        cornerRadius = CornerRadius(barW / 2f, barW / 2f),
                                    )
                                }
                            }
                        }
                    }
                }

                // 2. Whisper on-device transcription / translation
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        WhisperTask.entries.forEach { t ->
                            FilterChip(
                                selected = whisperTask == t,
                                onClick = { whisperTask = t },
                                enabled = !busy,
                                label = { Text(t.label) },
                            )
                        }
                    }
                    FilledTonalButton(
                        onClick = ::runWhisper,
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth().testTag("clone-voice-whisper"),
                    ) {
                        if (transcribing) {
                            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                            Spacer(Modifier.width(8.dp))
                            Text(
                                if (transcribeProgress > 0f && transcribeProgress < 0.85f)
                                    "Downloading Whisper… ${(transcribeProgress * 100).roundToInt()}%"
                                else "Transcribing on-device…",
                            )
                        } else {
                            Icon(Icons.Rounded.AutoAwesome, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text(if (whisperTask == WhisperTask.Translate) "Translate clip with Whisper" else "Transcribe clip with Whisper")
                        }
                    }
                    if (transcribing) {
                        LinearProgressIndicator(progress = { transcribeProgress.coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
                    }
                }
            }

            HorizontalDivider()

            // 3. Name, language, and transcript
            OutlinedTextField(
                value = name,
                onValueChange = { name = it.take(VoiceCodec.MAX_NAME_CHARS) },
                label = { Text("Voice name") },
                placeholder = { Text("My Voice") },
                singleLine = true,
                enabled = !cloning,
                shape = RoundedCornerShape(14.dp),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words),
                modifier = Modifier.fillMaxWidth().testTag("clone-voice-name"),
            )

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Language", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    ReverbLanguage.entries.forEach { lang ->
                        FilterChip(
                            selected = language == lang,
                            onClick = { language = lang },
                            enabled = !cloning,
                            label = { Text(lang.label) },
                        )
                    }
                }
            }

            OutlinedTextField(
                value = transcript,
                onValueChange = { transcript = it.take(VoiceCodec.MAX_TRANSCRIPT_CHARS) },
                label = { Text("Transcript") },
                placeholder = { Text("Exact words spoken in the clip (use Whisper above or type it)") },
                minLines = 3,
                maxLines = 6,
                enabled = !cloning,
                shape = RoundedCornerShape(14.dp),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                modifier = Modifier.fillMaxWidth().testTag("clone-voice-transcript"),
            )

            if (cloning) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    LinearProgressIndicator(progress = { cloneProgress.coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
                    Text(
                        if (cloneProgress < 0.9f) "Preparing voice encoder… ${(cloneProgress * 100).roundToInt()}%"
                        else "Encoding & saving voice…",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            error?.let { ErrorText(it, Modifier.testTag("clone-voice-error")) }

            Button(
                onClick = ::cloneAndSave,
                enabled = clip != null && name.isNotBlank() && transcript.isNotBlank() && !busy,
                modifier = Modifier.fillMaxWidth().testTag("clone-voice-save"),
            ) {
                if (cloning) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
                    Spacer(Modifier.width(8.dp))
                    Text("Cloning voice…")
                } else {
                    Text("Clone & Save")
                }
            }
        }
    }
}
