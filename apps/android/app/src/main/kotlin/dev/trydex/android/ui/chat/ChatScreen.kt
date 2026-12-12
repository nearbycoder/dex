package dev.trydex.android.ui.chat

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.GridView
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Monitor
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.NotificationsOff
import androidx.compose.material.icons.rounded.DoneAll
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.RestartAlt
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.trydex.android.ui.LocalApp
import dev.trydex.android.ui.LocalPip
import dev.trydex.android.ui.PipSource
import dev.trydex.android.ui.components.AgentAvatar
import dev.trydex.android.ui.components.BoneRows
import dev.trydex.android.ui.components.CompactTopBar
import dev.trydex.android.ui.components.EmptyState
import dev.trydex.android.ui.components.StatusDot
import dev.trydex.android.ui.components.haptics
import dev.trydex.android.ui.components.rememberConfirm
import dev.trydex.android.ui.machine.VmPreview
import dev.trydex.android.ui.nav.AgentEditor
import dev.trydex.android.ui.nav.ChatFiles
import dev.trydex.android.ui.nav.ChatControl
import dev.trydex.android.ui.nav.ChatMachine
import dev.trydex.android.ui.nav.GeneralSettings
import dev.trydex.android.ui.nav.NewChat
import dev.trydex.android.ui.nav.ProjectEditor
import dev.trydex.android.ui.theme.DexTheme
import dev.trydex.android.ui.ComposeRequests
import dev.trydex.android.ui.settings.AskForNotificationsOnce
import dev.trydex.core.model.CharacterProfile
import dev.trydex.core.model.SidekickNotify
import dev.trydex.core.model.SessionMeta
import dev.trydex.core.model.SpaceProfile
import dev.trydex.core.model.Spaces
import dev.trydex.core.model.VmInfo
import dev.trydex.core.model.VmStatus
import dev.trydex.core.model.Vms
import kotlinx.coroutines.flow.debounce

/** A chat: its transcript, live as the agent works, and the composer, queue, and pickers below it. */
@Composable
fun ChatScreen(id: String) {
    val app = LocalApp.current
    val repository = app.graph.repository
    val model: ChatViewModel = viewModel(key = "chat-$id") { ChatViewModel(id, repository) }
    val state by repository.state.collectAsStateWithLifecycle()
    val connected by repository.connected.collectAsStateWithLifecycle()
    val transcript by model.transcript.collectAsStateWithLifecycle()
    val pending by model.pending.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val confirm = rememberConfirm()
    val actions = rememberChatActions(snackbar, confirm)
    LaunchedEffect(model) { model.errors.collect { snackbar.showSnackbar(it) } }

    val session = remember(state?.sessions, id) { state?.sessions?.firstOrNull { it.id == id } }
    // A character's conversation: their face and name in the header, their greeting first, no inbox triage.
    val character = remember(state?.characters, session?.characterId) { state?.character(session?.characterId) }
    // A space's chat: its name and threads in the header. One of its threads: the way back to it.
    val space = remember(state?.spaces, session) { state?.coordinatedSpace(session) }
    val inSpace = remember(state?.spaces, space, session?.spaceId) { if (space == null) state?.space(session?.spaceId) else null }
    val vm = remember(state?.vmConfigured, state?.vms, id) { if (state?.vmConfigured == true) state?.vms?.firstOrNull { it.key == id } else null }
    // A chat can run several VMs at once; with more than one, its machine button opens the control panel of all of them.
    val chatVms = remember(state?.vmConfigured, state?.vms, id) {
        if (state?.vmConfigured == true) state?.vms.orEmpty().filter { Vms.chatOf(it.key) == id } else emptyList()
    }
    if (state != null && session == null) {
        Scaffold(topBar = { CompactTopBar(title = {}) }) { padding ->
            Box(Modifier.padding(padding).fillMaxSize()) { EmptyState("This chat no longer exists.") }
        }
        return
    }

    // A running VM can keep playing in Android's picture-in-picture window when you leave the app.
    val pip = LocalPip.current
    val pipSource = vm?.takeIf { it.status == VmStatus.Running }?.let { PipSource(it.key, session?.title ?: "VM desktop") }
    DisposableEffect(pipSource) {
        pipSource?.let(pip::offer)
        onDispose { pipSource?.let(pip::withdraw) }
    }

    var menu by remember { mutableStateOf(false) }
    var renaming by rememberSaveable { mutableStateOf(false) }
    val scroll = TopAppBarDefaults.pinnedScrollBehavior()
    // What you'd typed here comes back when you return, from another chat or after a restart.
    val drafts = app.graph.drafts
    val composer = rememberTextFieldState(drafts.get(id))
    var draft by remember { mutableStateOf<Draft?>(null) }
    LaunchedEffect(id) {
        snapshotFlow { composer.text.toString() }.debounce(400).collect { drafts.set(id, it) }
    }
    DisposableEffect(id) { onDispose { drafts.set(id, composer.text.toString()) } }

    // On screen: presence tells the agent (it marks the chat read and skips notifying about it), and its notification
    // goes away. Marking it read here too is the backup for an agent that missed the presence.
    val context = androidx.compose.ui.platform.LocalContext.current
    DisposableEffect(id) {
        repository.setOnScreen(id, true)
        dev.trydex.android.notifications.Notifier.clear(context, id)
        onDispose { repository.setOnScreen(id, false) }
    }
    val unread = session?.unread == true
    LaunchedEffect(id, unread, connected) {
        // Not once it's leaving: marking it unread closes it, and it mustn't read itself again on the way out.
        if (unread && connected && repository.isOnScreen(id)) {
            dev.trydex.android.notifications.Notifier.clear(context, id)
            runCatching { repository.api.markSessionRead(id) }
        }
    }
    // A widget's Message or a notification's Reply: the keyboard comes up, keeping what's typed.
    LaunchedEffect(id) {
        ComposeRequests.requests.collect { target ->
            if (target == id && ComposeRequests.take(id)) draft = Draft(composer.text.toString(), System.nanoTime())
        }
    }
    // The first sidekick you open is when the app asks whether it may notify you.
    AskForNotificationsOnce(character?.id)

    // A voice call: sidekicks get a dedicated Call button in the bar; every active chat also gets one-tap Voice Call in the composer.
    val agent = state?.agent(session?.agentId)
    val chatCall = rememberChatCall(id, snackbar, model::sendSpoken, onInterrupt = { model.stop() })
    val callable = character != null && character.sessionId == id
    val canMenuCall = connected && session != null && !callable && character == null && chatCall.call == null
    val activeCallTarget = remember(session, state, character, agent, space, callable) {
        if (session == null || space != null) null
        else if (character != null) if (callable) CallTarget.forCharacter(character, state) else null
        else CallTarget.forChat(session, state, null, agent)
    }
    // Silently pre-warm Reverb TTS weights ONLY if already downloaded on device so tapping Call is near-instant.
    LaunchedEffect(activeCallTarget?.voice?.id, activeCallTarget?.voiceUpdatedAt) {
        val target = activeCallTarget ?: return@LaunchedEffect
        app.graph.voice.speech.warmIfCached(target.voice, target.voiceUpdatedAt)
    }

    Box(Modifier.fillMaxSize()) {
        Scaffold(
            modifier = Modifier.nestedScroll(scroll.nestedScrollConnection).testTag("chat-screen"),
            topBar = {
                ChatTopBar(
                    session = session,
                    character = character,
                    space = space,
                    running = transcript.running,
                    vm = vm,
                    chatVms = chatVms,
                    onRename = { renaming = true },
                    onMenu = { menu = true },
                    actions = actions,
                    scroll = scroll,
                    call = { if (callable && character != null) CallButton(character, state, chatCall, enabled = connected) },
                )
            },
            snackbarHost = { SnackbarHost(snackbar) },
            contentWindowInsets = WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal),
        ) { padding ->
            Box(Modifier.fillMaxSize().padding(padding)) {
                Column(Modifier.fillMaxSize()) {
                    Box(Modifier.weight(1f).fillMaxWidth()) {
                        // Files saved into this chat replace the VM links they came from.
                        val media = remember(transcript.artifacts, transcript.savingArtifacts, id) {
                            dev.trydex.android.ui.components.ChatMedia(
                                bySource = transcript.artifacts.mapNotNull { artifact -> artifact.source?.let { it to artifact } }.toMap(),
                                saving = transcript.savingArtifacts.toSet(),
                                save = { url -> repository.api.saveArtifact(id, url) },
                            )
                        }
                        if (transcript.loaded) androidx.compose.runtime.CompositionLocalProvider(dev.trydex.android.ui.components.LocalChatMedia provides media) {
                            MessageList(
                                sessionId = id,
                                transcript = transcript,
                                pending = pending,
                                onSend = model::send,
                                character = character,
                                emptyHint = if (space != null) dev.trydex.core.model.Spaces.EMPTY_HINT else null,
                                onContinue = if (connected) model::continueRun else null,
                                modifier = Modifier.fillMaxSize(),
                                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                            )
                        } else {
                            ChatSkeleton()
                        }
                    }
                    Column(
                        Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)).padding(horizontal = 12.dp).padding(bottom = 12.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Column(Modifier.widthIn(max = 800.dp).fillMaxWidth()) {
                            if (session != null && state != null) ProviderWarning(session, state!!)
                            if (character != null && character.sessionId != id) EarlierConversationNote(character)
                            if (inSpace != null) InSpaceNote(inSpace)
                            QueuePanel(transcript.queue, transcript.queueHeld, transcript.running, remember(id) { queueActions(id, app) })
                            Composer(
                                onSend = model::send,
                                onStop = model::stop,
                                onVoiceCall = activeCallTarget?.let { target ->
                                    { chatCall.request(context, app.graph.voice.unavailable(), target) }
                                },
                                voiceCallLabel = activeCallTarget?.let { "Talk with ${it.name}" } ?: "Start voice call",
                                running = transcript.running,
                                enabled = connected,
                                autoFocus = false,
                                draft = draft,
                                state = composer,
                                placeholder = if (transcript.running) "Queue a follow-up…" else "Message ${character?.name ?: "Dex"}, or / for skills…",
                                toolbar = {
                                    if (session != null) {
                                        ModelPicker(session.model, session.thinking, onChange = { picked, thinking ->
                                            model.configure(picked, thinking)
                                        }, compact = app.panes > 1)
                                        McpPicker(state?.mcp.orEmpty(), session.mcpServers, onChange = { model.configureMcp(it) })
                                    }
                                },
                            )
                        }
                    }
                }
                if (vm != null && (vm.status == VmStatus.Running || vm.status == VmStatus.Starting)) {
                    VmPreview(vm, session?.title ?: "VM desktop")
                }
            }
        }
        val call = chatCall.call
        val callTarget = chatCall.activeTarget
        if (call != null && callTarget != null) VoiceCallScreen(call, callTarget, model.transcript, onClose = chatCall::end)
    }

    if (menu && session != null) {
        val voiceDevices = app.graph.voice
        ChatMenuSheet(
            session = session,
            actions = actions,
            onDismiss = { menu = false },
            showMute = true,
            character = character,
            showFiles = vm != null && narrowBar(),
            space = space ?: inSpace,
            onVoiceCall = if (canMenuCall) {
                { chatCall.request(context, voiceDevices.unavailable(), CallTarget.forChat(session, state, character, agent)) }
            } else null,
        )
    }
    if (renaming && session != null) RenameDialog(session, onDismiss = { renaming = false }) { title -> model.rename(title) }
}

/** Whether the chat's bar is phone-width: the machine as an icon, Files and mute in the menu. */
@Composable
private fun narrowBar(): Boolean = barNarrowerThan(600.dp)

@Composable
private fun barNarrowerThan(width: androidx.compose.ui.unit.Dp): Boolean {
    val app = LocalApp.current
    val window = androidx.compose.ui.platform.LocalWindowInfo.current
    val density = androidx.compose.ui.platform.LocalDensity.current
    return with(density) { window.containerSize.width.toDp() } / maxOf(1, app.panes) < width
}

private fun queueActions(sessionId: String, app: dev.trydex.android.ui.AppContext) = object : QueueActions {
    private val api get() = app.graph.repository.api
    override suspend fun move(id: String, index: Int) = api.moveQueued(sessionId, id, index)
    override suspend fun remove(id: String) = api.removeQueued(sessionId, id)
    override suspend fun edit(id: String, text: String) = api.editQueued(sessionId, id, text)
    override suspend fun steer(id: String) = api.steerQueued(sessionId, id)
}

/** The chat's provider isn't connected, so it can't answer: say so, with the way to fix it. */
@Composable
private fun ProviderWarning(session: SessionMeta, state: dev.trydex.core.model.DexState) {
    val app = LocalApp.current
    val provider = app.graph.models.providerOf(session.model)
    val connected = state.connectedProviders[provider] == true
    if (connected) return
    Surface(
        onClick = { app.navigator.open(GeneralSettings) },
        shape = androidx.compose.foundation.shape.RoundedCornerShape(16.dp),
        color = DexTheme.colors.warningContainer,
        contentColor = DexTheme.colors.onWarningContainer,
        modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp).testTag("provider-warning"),
    ) {
        Row(Modifier.padding(horizontal = 14.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(Icons.Outlined.Key, contentDescription = null, modifier = Modifier.size(18.dp))
            Text("Connect ${provider.displayName} to get answers, or pick another model", style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
private fun ChatTopBar(
    session: SessionMeta?,
    character: CharacterProfile?,
    space: SpaceProfile?,
    running: Boolean,
    vm: VmInfo?,
    /** All of the chat's VMs (it can run several; vm is its first). */
    chatVms: List<VmInfo>,
    onRename: () -> Unit,
    onMenu: () -> Unit,
    actions: ChatActions,
    scroll: androidx.compose.material3.TopAppBarScrollBehavior,
    /** A sidekick's Call button, in their current conversation. */
    call: @Composable () -> Unit = {},
) {
    val app = LocalApp.current
    val state by app.graph.repository.state.collectAsStateWithLifecycle()
    val haptics = haptics()
    val agent = session?.agentId?.let { id -> state?.agents?.firstOrNull { it.id == id } }
    val project = session?.projectId?.let { id -> state?.projects?.firstOrNull { it.id == id } }
    val naming = session != null && session.id in Naming.ids
    // A phone-width pane keeps room for the title: the machine as an icon, Files and mute in the menu.
    val narrow = narrowBar()
    CompactTopBar(
        scrollBehavior = scroll,
        title = {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                project?.let {
                    IconButton(onClick = { app.navigator.open(ProjectEditor(it.id)) }, modifier = Modifier.size(32.dp)) {
                        AgentAvatar(it.icon, it.color, size = 28.dp, image = it.image, modifier = Modifier.semantics { contentDescription = "${it.name} project" })
                    }
                }
                // On a phone, a project's face stands for the chat, leaving the title room.
                agent?.takeIf { project == null || app.panes > 1 }?.let {
                    IconButton(onClick = { app.navigator.open(AgentEditor(it.id)) }, modifier = Modifier.size(32.dp)) {
                        AgentAvatar(it.icon, it.color, size = 28.dp, modifier = Modifier.semantics { contentDescription = "${it.name} agent" })
                    }
                }
                if (session == null) {
                    dev.trydex.android.ui.components.Bone(width = 176.dp, height = 18.dp)
                } else if (character != null) {
                    CharacterChatTitle(character, session, running)
                } else if (space != null) {
                    SpaceChatTitle(space, running)
                } else {
                    val pulse = if (naming) {
                        rememberInfiniteTransition(label = "naming").animateFloat(1f, 0.4f, infiniteRepeatable(tween(700), RepeatMode.Reverse), label = "pulse").value
                    } else 1f
                    TextButton(onClick = onRename, modifier = Modifier.testTag("chat-title"), contentPadding = PaddingValues(horizontal = 4.dp)) {
                        Text(
                            session.title,
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.graphicsLayer { alpha = pulse }.semantics { if (naming) contentDescription = "Writing a new title…" },
                        )
                    }
                }
            }
        },
        actions = {
            val current = state
            if (space != null && current != null) SpaceThreadsButton(space, Spaces.threads(space, current.sessions), current, narrow)
            if (chatVms.size > 1) {
                val starting = chatVms.any { it.settingUp || it.status == VmStatus.Starting }
                val color = when {
                    starting -> DexTheme.colors.warning
                    chatVms.any { it.running } -> DexTheme.colors.success
                    else -> MaterialTheme.colorScheme.outline
                }
                val describe = Modifier.testTag("vms-chip").semantics { contentDescription = "Watch all ${chatVms.size} of this chat's VMs" }
                if (narrow) {
                    IconButton(onClick = { session?.let { app.navigator.open(ChatControl(it.id)) } }, modifier = describe) {
                        Box {
                            Icon(Icons.Outlined.GridView, contentDescription = null)
                            Box(Modifier.align(Alignment.TopEnd)) { StatusDot(color, pulsing = starting, size = 6.dp) }
                        }
                    }
                } else {
                    AssistChip(
                        onClick = { session?.let { app.navigator.open(ChatControl(it.id)) } },
                        label = { Text("${chatVms.size} VMs") },
                        leadingIcon = {
                            Box {
                                Icon(Icons.Outlined.GridView, contentDescription = null, modifier = Modifier.size(AssistChipDefaults.IconSize))
                                Box(Modifier.align(Alignment.TopEnd)) { StatusDot(color, pulsing = starting, size = 6.dp) }
                            }
                        },
                        modifier = Modifier.padding(end = 4.dp).then(describe),
                    )
                }
            } else if (vm != null) {
                val starting = vm.settingUp || vm.status == VmStatus.Starting
                val dot = @Composable {
                    StatusDot(
                        when {
                            starting -> DexTheme.colors.warning
                            vm.running -> DexTheme.colors.success
                            else -> MaterialTheme.colorScheme.outline
                        },
                        pulsing = starting, size = 6.dp,
                    )
                }
                val describe = Modifier.testTag("vm-chip").semantics { contentDescription = "Watch or take over this chat's VM" }
                if (narrow) {
                    IconButton(onClick = { app.navigator.open(ChatMachine(vm.key)) }, modifier = describe) {
                        Box {
                            Icon(Icons.Outlined.Monitor, contentDescription = null)
                            Box(Modifier.align(Alignment.TopEnd)) { dot() }
                        }
                    }
                } else {
                    // The web's Files button: the chat VM's files and their changes, beside the chat.
                    AssistChip(
                        onClick = { app.navigator.open(ChatFiles(vm.key)) },
                        label = { Text("Files") },
                        leadingIcon = { Icon(Icons.Outlined.FolderOpen, contentDescription = null, modifier = Modifier.size(AssistChipDefaults.IconSize)) },
                        modifier = Modifier.padding(end = 6.dp).testTag("files-chip").semantics { contentDescription = "Browse this chat's VM files" },
                    )
                    AssistChip(
                        onClick = { app.navigator.open(ChatMachine(vm.key)) },
                        label = { Text(if (vm.settingUp) "Setting up" else "Machine") },
                        leadingIcon = {
                            Box {
                                Icon(Icons.Outlined.Monitor, contentDescription = null, modifier = Modifier.size(AssistChipDefaults.IconSize))
                                Box(Modifier.align(Alignment.TopEnd)) { dot() }
                            }
                        },
                        modifier = Modifier.padding(end = 4.dp).then(describe),
                    )
                }
            }
            call()
            if (session != null && character != null) {
                // A sidekick's notifications: every message, or off (their page has "when they reach out" too).
                val notify = character.notifyLevel
                IconToggleButton(
                    checked = notify != SidekickNotify.Off,
                    onCheckedChange = { on -> haptics.toggle(on); actions.setNotify(character, if (on) SidekickNotify.All else SidekickNotify.Off) },
                    modifier = Modifier.testTag("character-notify"),
                ) {
                    Icon(
                        if (notify == SidekickNotify.Off) Icons.Outlined.NotificationsOff else Icons.Outlined.Notifications,
                        contentDescription = when (notify) {
                            SidekickNotify.Off -> "Notifications from ${character.name} are off. Tap to turn them on."
                            SidekickNotify.All -> "Notifying you of every message from ${character.name}. Tap to turn off."
                            SidekickNotify.Reachouts -> "Notifying you when ${character.name} reaches out. Tap to turn off."
                        },
                        tint = if (notify == SidekickNotify.Off) DexTheme.colors.warning else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (session != null && character == null && !narrow) {
                IconToggleButton(checked = session.muted, onCheckedChange = { haptics.toggle(it); actions.mute(session) }, modifier = Modifier.testTag("mute")) {
                    Icon(
                        if (session.muted) Icons.Outlined.NotificationsOff else Icons.Outlined.Notifications,
                        contentDescription = if (session.muted) "Notifications muted for this chat. Tap to unmute." else "Mute notifications for this chat",
                        tint = if (session.muted) DexTheme.colors.warning else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (session != null && character != null) {
                IconButton(onClick = { actions.restartCharacter(character) }, modifier = Modifier.testTag("character-start-over")) {
                    Icon(Icons.Rounded.RestartAlt, contentDescription = "Start a new conversation with ${character.name}", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            // On a phone the list isn't beside the chat: the other chats are one tap away instead (the switcher starts
            // a new chat too, and a wide bar has its own button for it), and settling is in the menu (and a swipe on
            // the list). A portrait phone keeps its room for the title.
            val phone = app.panes < 2
            if (session != null && phone) {
                if (!barNarrowerThan(480.dp)) {
                    IconButton(onClick = { haptics.tap(); app.navigator.open(NewChat(nonce = System.nanoTime())) }, modifier = Modifier.testTag("chat-new-chat")) {
                        Icon(Icons.Rounded.Edit, contentDescription = "New chat")
                    }
                }
                ChatSwitcherButton(session.id)
            }
            // Space chats live under their space, not in the inbox: nothing to settle.
            if (session != null && character == null && session.spaceId == null && !phone) {
                val settled = session.settledAt != null
                IconToggleButton(checked = settled, onCheckedChange = { haptics.toggle(it); actions.settle(session, it) }, modifier = Modifier.testTag("settle")) {
                    Icon(
                        Icons.Rounded.DoneAll,
                        contentDescription = if (settled) "Settled. Tap to move it back to the inbox." else "Settle: done for now",
                        tint = if (settled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (session != null) {
                IconButton(onClick = onMenu, modifier = Modifier.testTag("chat-options")) { Icon(Icons.Rounded.MoreVert, contentDescription = "Chat options") }
            }
        },
    )
}

@Composable
private fun RenameDialog(session: SessionMeta, onDismiss: () -> Unit, onRename: (String) -> Unit) {
    val text = rememberTextFieldState(session.title)
    // The keyboard comes up with the whole title selected, ready to type over.
    val focus = remember { androidx.compose.ui.focus.FocusRequester() }
    LaunchedEffect(Unit) {
        text.edit { selection = androidx.compose.ui.text.TextRange(0, length) }
        focus.requestFocus()
    }
    val title = text.text.toString().trim()
    val rename = {
        if (title.isNotEmpty()) {
            onRename(title)
            onDismiss()
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Rename chat") },
        text = {
            OutlinedTextField(
                state = text,
                lineLimits = TextFieldLineLimits.SingleLine,
                keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(capitalization = androidx.compose.ui.text.input.KeyboardCapitalization.Sentences, imeAction = androidx.compose.ui.text.input.ImeAction.Done),
                onKeyboardAction = { rename() },
                modifier = Modifier.fillMaxWidth().focusRequester(focus).testTag("rename-input"),
            )
        },
        confirmButton = {
            TextButton(onClick = rename, enabled = title.isNotEmpty(), modifier = Modifier.testTag("rename-save")) { Text("Rename") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

/** The chat's skeleton: a few message-shaped bones while its transcript loads. */
@Composable
fun ChatSkeleton() {
    Column(Modifier.fillMaxSize().padding(16.dp).testTag("chat-skeleton"), verticalArrangement = Arrangement.spacedBy(20.dp, Alignment.Bottom)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            dev.trydex.android.ui.components.Bone(width = 200.dp, height = 40.dp)
        }
        BoneRows(4)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            dev.trydex.android.ui.components.Bone(width = 140.dp, height = 40.dp)
        }
        BoneRows(3)
    }
}
