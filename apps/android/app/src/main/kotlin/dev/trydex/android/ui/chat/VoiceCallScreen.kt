package dev.trydex.android.ui.chat

import android.Manifest
import android.animation.ValueAnimator
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Call
import androidx.compose.material.icons.rounded.CallEnd
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilledTonalIconToggleButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.trydex.android.ui.LocalApp
import dev.trydex.android.ui.components.AgentAvatar
import dev.trydex.android.ui.components.CharacterAvatar
import dev.trydex.android.ui.theme.DexTheme
import dev.trydex.core.model.AgentProfile
import dev.trydex.core.model.CharacterProfile
import dev.trydex.core.model.DexState
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.SessionMeta
import dev.trydex.core.model.TranscriptState
import dev.trydex.core.model.Voice
import dev.trydex.core.model.Voices
import dev.trydex.core.voice.CallPhase
import dev.trydex.core.voice.VoiceCall
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/** Who a voice call is talking with: a sidekick, an agent, or Dex in an ordinary chat. */
data class CallTarget(
    val name: String,
    val voice: Voice,
    val voiceUpdatedAt: Long? = null,
    val language: ReverbLanguage? = null,
    val character: CharacterProfile? = null,
    val agent: AgentProfile? = null,
) {
    companion object {
        fun forCharacter(character: CharacterProfile, state: DexState?): CallTarget {
            val customIds = state?.customVoiceIds
            val voice = Voices.voiceOf(character, customIds)
            val custom = state?.voice(voice.id)
            return CallTarget(
                name = character.name,
                voice = voice,
                voiceUpdatedAt = custom?.updatedAt,
                language = custom?.language ?: voice.presetInfo?.language,
                character = character,
            )
        }

        fun forChat(session: SessionMeta, state: DexState?, character: CharacterProfile?, agent: AgentProfile?): CallTarget {
            if (character != null) return forCharacter(character, state)
            val customIds = state?.customVoiceIds
            val defaultVoice = state?.settings?.defaultVoice
            if (agent != null) {
                val voice = Voices.voiceOf(agent, defaultVoice, customIds)
                val custom = state?.voice(voice.id)
                return CallTarget(
                    name = agent.name,
                    voice = voice,
                    voiceUpdatedAt = custom?.updatedAt,
                    language = custom?.language ?: voice.presetInfo?.language,
                    agent = agent,
                )
            }
            val voice = Voices.voiceOf(session.id, defaultVoice, customIds)
            val custom = state?.voice(voice.id)
            return CallTarget(
                name = session.title.ifBlank { "Dex" },
                voice = voice,
                voiceUpdatedAt = custom?.updatedAt,
                language = custom?.language ?: voice.presetInfo?.language,
            )
        }
    }
}

/**
 * A chat's voice call (the web's voice-call.tsx): works for sidekicks, agents, and ordinary chats.
 * Asks for the microphone (saying why first), and the call lives as long as the chat is on screen and the app in front.
 */
@Stable
class ChatCall(
    val scope: CoroutineScope,
    val snackbar: SnackbarHostState,
    private val start: (CallTarget) -> VoiceCall,
) {
    var call by mutableStateOf<VoiceCall?>(null)
        private set
    var activeTarget by mutableStateOf<CallTarget?>(null)
        private set
    /** Asking for the microphone, for this call target. */
    var asking by mutableStateOf<CallTarget?>(null)
    /** Target waiting for the system permission prompt result. */
    var pendingPermission by mutableStateOf<CallTarget?>(null)

    fun begin(target: CallTarget) {
        if (call == null) {
            activeTarget = target
            call = start(target)
        }
    }

    fun request(context: Context, unavailableReason: String?, target: CallTarget) {
        when {
            unavailableReason != null -> say(unavailableReason)
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED -> begin(target)
            else -> asking = target
        }
    }

    fun end() {
        call?.end()
        call = null
        activeTarget = null
    }

    fun say(message: String) = scope.launch { snackbar.showSnackbar(message) }
}

/** Calls in a chat: the call's state, the microphone permission dialog/launcher, and ending on exit/background. */
@Composable
fun rememberChatCall(sessionId: String, snackbar: SnackbarHostState, send: suspend (String) -> Unit): ChatCall {
    val app = LocalApp.current
    val devices = app.graph.voice
    val context = LocalContext.current
    val activity = context as? android.app.Activity
    // The call's own work runs on the main thread, not paced by frames.
    val scope = rememberCoroutineScope { Dispatchers.Main }
    val chatCall = remember(sessionId) {
        ChatCall(scope, snackbar) { target ->
            VoiceCall(
                voice = target.voice,
                send = send,
                recognition = devices.recognition(),
                speech = devices.speech,
                player = devices.player(),
                scope = scope,
                voiceUpdatedAt = target.voiceUpdatedAt,
                language = target.language,
            ).also { it.start() }
        }
    }

    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val target = chatCall.pendingPermission
        chatCall.pendingPermission = null
        when {
            granted && target != null -> chatCall.begin(target)
            // Denied for good: only Settings can allow it now.
            !granted && activity != null && !activity.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) -> chatCall.scope.launch {
                val result = chatCall.snackbar.showSnackbar("Calls need the microphone. Allow it in Settings.", actionLabel = "Settings", duration = SnackbarDuration.Long)
                if (result == SnackbarResult.ActionPerformed) {
                    context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            }
            !granted -> chatCall.say("Calls need the microphone.")
        }
    }

    chatCall.asking?.let { asking ->
        AlertDialog(
            onDismissRequest = { chatCall.asking = null },
            title = { Text("Talk with ${asking.name}") },
            text = {
                Text(
                    "On a call, Dex listens through your microphone with your phone's own speech recognition, and sends what you say to " +
                        "${asking.name} as a message. ${asking.name} answers out loud. It listens only while the call is open.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        chatCall.asking = null
                        chatCall.pendingPermission = asking
                        permission.launch(Manifest.permission.RECORD_AUDIO)
                    },
                    modifier = Modifier.testTag("call-allow-microphone"),
                ) {
                    Text("Allow microphone")
                }
            },
            dismissButton = { TextButton(onClick = { chatCall.asking = null }) { Text("Not now") } },
        )
    }

    // Leaving the chat, or the app (the microphone can't be used from the background), ends the call.
    DisposableEffect(chatCall) { onDispose { chatCall.end() } }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { chatCall.end() }
    // The call holds the device's audio while it lasts.
    val call = chatCall.call
    DisposableEffect(call) {
        val release = if (call != null) devices.claimAudio() else null
        onDispose { release?.invoke() }
    }
    return chatCall
}

/** The bar's Call button for a sidekick's active conversation. */
@Composable
fun CallButton(character: CharacterProfile, state: DexState?, chatCall: ChatCall, enabled: Boolean) {
    val context = LocalContext.current
    val devices = LocalApp.current.graph.voice
    IconButton(
        onClick = {
            chatCall.request(context, devices.unavailable(), CallTarget.forCharacter(character, state))
        },
        enabled = enabled && chatCall.call == null,
        modifier = Modifier.testTag("character-call"),
    ) {
        Icon(Icons.Outlined.Call, contentDescription = "Call ${character.name}")
    }
}

/**
 * A call in progress, over the chat: avatar (moves with their voice), status, live captions, Mute and End.
 */
@Composable
fun VoiceCallScreen(call: VoiceCall, target: CallTarget, transcript: StateFlow<TranscriptState>, onClose: () -> Unit) {
    val state by call.state.collectAsStateWithLifecycle()
    // Their reply, as the chat has it, read as it streams.
    LaunchedEffect(call) { transcript.collect { call.reply(Voices.latestReply(it)) } }
    // Their voice's loudness, each frame while they speak (unless animations are off).
    var level by remember { mutableFloatStateOf(0f) }
    val speaking = state.phase == CallPhase.Speaking
    LaunchedEffect(call, speaking) {
        level = 0f
        if (speaking && ValueAnimator.areAnimatorsEnabled()) while (true) withFrameNanos { level = call.level() }
    }
    BackHandler { onClose() }
    val over = state.over
    Box(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).windowInsetsPadding(WindowInsets.safeDrawing).testTag("voice-call"),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            Modifier.widthIn(max = 480.dp).fillMaxSize().padding(horizontal = 24.dp, vertical = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Column(
                Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(24.dp, Alignment.CenterVertically),
            ) {
                // Avatar grows subtly with their voice.
                Box(Modifier.graphicsLayer { val scale = 1f + level * 0.12f; scaleX = scale; scaleY = scale }) {
                    when {
                        target.character != null -> CharacterAvatar(target.character, size = 160.dp, live = !over)
                        target.agent != null -> AgentAvatar(target.agent.icon, target.agent.color, size = 128.dp)
                        else -> Surface(
                            shape = CircleShape,
                            color = MaterialTheme.colorScheme.primaryContainer,
                            modifier = Modifier.size(128.dp),
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    Icons.Rounded.GraphicEq,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.onPrimaryContainer,
                                    modifier = Modifier.size(56.dp),
                                )
                            }
                        }
                    }
                }
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(target.name, style = MaterialTheme.typography.headlineSmall, color = MaterialTheme.colorScheme.onSurface)
                    Text(
                        state.status,
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (state.phase == CallPhase.Listening && !state.muted) DexTheme.colors.success else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 4.dp).testTag("call-status").semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
                Column(Modifier.fillMaxWidth().heightIn(min = 96.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (state.saying.isNotEmpty()) {
                        Text(state.saying, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center, modifier = Modifier.testTag("call-saying"))
                    } else if (state.heard.isNotEmpty()) {
                        Text("“${state.heard}”", style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center, modifier = Modifier.testTag("call-heard"))
                    }
                    state.error?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center, modifier = Modifier.testTag("call-error")) }
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(32.dp), verticalAlignment = Alignment.CenterVertically) {
                if (!over) {
                    FilledTonalIconToggleButton(
                        checked = state.muted,
                        onCheckedChange = { call.setMuted(it) },
                        modifier = Modifier.size(64.dp).testTag("call-mute"),
                    ) {
                        Icon(if (state.muted) Icons.Rounded.MicOff else Icons.Rounded.Mic, contentDescription = if (state.muted) "Unmute" else "Mute", modifier = Modifier.size(28.dp))
                    }
                }
                FilledIconButton(
                    onClick = onClose,
                    colors = IconButtonDefaults.filledIconButtonColors(containerColor = MaterialTheme.colorScheme.error, contentColor = MaterialTheme.colorScheme.onError),
                    modifier = Modifier.size(64.dp).testTag("call-end"),
                ) {
                    Icon(Icons.Rounded.CallEnd, contentDescription = if (over) "Close" else "End call", modifier = Modifier.size(28.dp))
                }
            }
        }
    }
}
