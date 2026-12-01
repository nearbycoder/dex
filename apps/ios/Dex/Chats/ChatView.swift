import DexCore
import SwiftUI

/// One chat: its header (agent and project, title, machine, mute, settle, menu), its transcript (pinned to the latest
/// message), the queue, and the composer. A character's conversation has their face and name in the header instead,
/// their greeting first, and no inbox triage (it isn't in the inbox). A space's chat has the space's name and goal, its
/// threads (a button, and cards in the replies), and the updates they send; a thread's chat shows its space.
struct ChatView: View {
    @Environment(DexClient.self) private var client
    @Environment(Router.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    let sessionId: String
    @State private var feed: ChatFeed?
    /// The chat's message box, kept when you go to another chat and come back.
    @State private var composer: ComposerModel
    @State private var links = LinkOpener()
    @State private var renaming = false
    @State private var draft = ""
    /// A voice call in this chat (sidekick, agent, or regular chat), over the whole screen while it lasts.
    @State private var activeCall: (call: VoiceCall, target: CallTarget)?

    init(sessionId: String) {
        self.sessionId = sessionId
        _composer = State(initialValue: Drafts.shared.composer(for: sessionId))
    }

    var body: some View {
        Group {
            if let feed {
                content(feed)
            } else {
                TranscriptSkeleton().frame(maxHeight: .infinity, alignment: .top).padding(.horizontal, 16)
            }
        }
        .environment(links)
        // A phone in landscape is too short for the tab bar and the transcript; going back to the list brings it back.
        .toolbarVisibility(sizeClass == .compact && verticalSizeClass == .compact ? .hidden : .automatic, for: .tabBar)
        .onAppear {
            if feed == nil { feed = client.chat(sessionId) }
            Notifications.shared.clear(sessionId: sessionId)
            // Presence marks it read on the agent; this is the backup (and covers a socket that's still connecting).
            Task { await client.markRead(sessionId) }
            // The first time you open a sidekick: they can reach out, so it's a good moment to ask.
            if client.state?.session(sessionId)?.characterId != nil { Notifications.shared.requestPermissionIfNeeded() }
        }
        // Read while it's open (a reply that came in as the socket reconnected).
        .onChange(of: client.state?.session(sessionId)?.unread) { _, unread in
            if unread == true, client.watchedChat == sessionId { Task { await client.markRead(sessionId) } }
        }
        // A widget's Message button: the caret in the box once it's there.
        .task(id: router.composeRequest) {
            guard router.composeRequest == sessionId else { return }
            try? await Task.sleep(for: .milliseconds(450))
            guard !Task.isCancelled else { return }
            composer.focusRequest += 1
            router.composeRequest = nil
        }
    }

    private func resolvedCallTarget(session: SessionMeta?, character: CharacterProfile?, space: SpaceProfile?) -> CallTarget? {
        guard space == nil else { return nil }
        if let character {
            guard character.sessionId == sessionId else { return nil }
            return .character(character, state: client.state)
        }
        guard let session else { return nil }
        if let agent = client.state?.agent(session.agentId) {
            return .agent(agent, state: client.state)
        }
        return .chat(session, state: client.state)
    }

    private func startVoiceCall(feed: ChatFeed, target: CallTarget) {
        guard activeCall == nil else { return }
        activeCall = (Calls.start(target: target, feed: feed, client: client), target)
    }

    @ViewBuilder
    private func content(_ feed: ChatFeed) -> some View {
        let session = client.state?.session(sessionId)
        let character = client.state?.character(session?.characterId)
        let space = client.state?.coordinated(by: sessionId)
        let threadSpace = space == nil ? client.state?.space(session?.spaceId) : nil
        let callTarget = resolvedCallTarget(session: session, character: character, space: space)
        if client.state != nil, session == nil {
            EmptyStateView(title: "Chat Not Found", symbol: "bubble.left.and.exclamationmark.bubble.right", message: "This chat no longer exists.")
        } else {
            TranscriptView(feed: feed, composer: composer, speaker: character, space: space, send: { text in sendNow(text, feed: feed) })
                .environment(\.chatFeed, feed)
                .environment(\.markdownMedia, ChatMediaView.resolver(server: client.server))
                // Silently pre-warm Reverb TTS weights if already downloaded on device so tapping Call is instant.
                .task(id: callTarget?.voice.rawValue) {
                    if let callTarget {
                        Calls.prewarmIfCached(target: callTarget, client: client)
                    }
                }
                // iPhone (no list beside the chat): the other chats that are working or have a reply, a tap away. A bar,
                // so the transcript fades under it as under the navigation bar.
                .safeAreaBar(edge: .top, spacing: 0) {
                    VStack(spacing: 0) {
                        if sizeClass == .compact {
                            ActiveChatsStrip(current: sessionId)
                                .animation(.smooth, value: Inbox.active(client.state?.conversationsOutsideThreads ?? [], waiting: client.state?.waitingChats ?? [], excluding: sessionId).map(\.id))
                        }
                        // A thread: which space it's in, and back to it.
                        if let threadSpace { ThreadBanner(space: threadSpace) }
                    }
                }
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    ChatComposerArea(
                        feed: feed,
                        session: session,
                        character: character,
                        space: space,
                        composer: composer,
                        onVoiceCall: callTarget.map { target in { startVoiceCall(feed: feed, target: target) } },
                        voiceCallLabel: callTarget.map { "Talk with \($0.name)" } ?? "Start Voice Call"
                    ) { text, attachments in
                        try await send(text, attachments: attachments, feed: feed)
                    }
                }
                .navigationTitle(character?.name ?? space?.name ?? session?.title ?? "")
                .navigationSubtitle(character != nil ? "" : space.map(Self.goalLine) ?? subtitle(session))
                .navigationBarTitleDisplayMode(.inline)
                // A character's conversation is titled with their name, a space's chat with the space's (Edit Space
                // renames it): nothing to rename here (and no menu's chevron).
                .toolbarTitleMenu(if: character == nil && space == nil) {
                    if let session {
                        ChatTitleMenu(session: session) {
                            draft = session.title
                            renaming = true
                        }
                    }
                }
                .toolbar {
                    ChatToolbar(feed: feed, session: session, character: character, space: space) {
                        if let callTarget {
                            startVoiceCall(feed: feed, target: callTarget)
                        }
                    }
                }
                .fullScreenCover(isPresented: Binding(get: { activeCall != nil }, set: { if !$0 { activeCall?.call.end(); activeCall = nil } })) {
                    if let activeCall {
                        CallView(call: activeCall.call, target: activeCall.target, feed: feed) { self.activeCall = nil }
                    }
                }
                .alert("Rename Chat", isPresented: $renaming) {
                    TextField("Title", text: $draft).accessibilityIdentifier("chat.rename.field")
                    Button("Save") { client.perform { try await feed.rename(draft) } }
                        .keyboardShortcut(.defaultAction)
                    Button("Cancel", role: .cancel) {}
                }
                .overlay(alignment: .bottomTrailing) {
                    if let vm = client.state?.vm(sessionId), vm.status == "running" || vm.status == "starting" {
                        VmPreviewOverlay(vm: vm)
                    }
                }
                // The VM's files, in a sheet. (Not an inspector: on iPhone its toolbar took over the chat's own, even closed.)
                .sheet(isPresented: Binding(get: { router.vmFiles == sessionId }, set: { if !$0 { router.vmFiles = nil } })) {
                    VmFilesPanel(sessionId: sessionId, running: feed.transcript.running) { router.vmFiles = nil }
                        .presentationDetents([.large, .medium])
                        .presentationSizing(.page)
                        .tint(.dexAccent)
                }
        }
    }

    /// Under a space's name: the first line of its goal.
    static func goalLine(_ space: SpaceProfile) -> String {
        space.goal.split(separator: "\n").first.map { String($0).trimmingCharacters(in: .whitespaces) } ?? ""
    }

    /// Under the title: "Writing a new title…" while one is being written, else the chat's project and agent.
    private func subtitle(_ session: SessionMeta?) -> String {
        guard let session else { return "" }
        if TitleNaming.shared.isNaming(session.id) { return "Writing a new title…" }
        return [client.state?.project(session.projectId)?.name, client.state?.agent(session.agentId)?.name].compactMap { $0 }.joined(separator: " · ")
    }

    private func send(_ text: String, attachments: [ChatAttachment] = [], feed: ChatFeed) async throws {
        Notifications.shared.requestPermissionIfNeeded()
        try await feed.send(text, attachments: attachments)
    }

    /// Sends without waiting (a retry, a message from a card), reporting a failure as the notice.
    private func sendNow(_ text: String, feed: ChatFeed) {
        client.perform { try await send(text, feed: feed) }
    }
}

/// The chat's header: its agent and project (to their Library pages), its title (tap for rename and a new title),
/// the machine, mute, settle, and the chat's menu.
struct ChatToolbar: ToolbarContent {
    @Environment(DexClient.self) private var client
    @Environment(Router.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    let feed: ChatFeed
    let session: SessionMeta?
    var character: CharacterProfile? = nil
    var space: SpaceProfile? = nil
    /// Starts a voice call with the sidekick.
    var call: (() -> Void)? = nil

    var body: some ToolbarContent {
        if let character, let session {
            ToolbarItem(placement: .principal) {
                CharacterHeader(character: character, session: session, typing: feed.transcript.running)
            }
            .sharedBackgroundVisibility(.hidden)
            // A call, in their current conversation.
            if let call, character.sessionId == session.id {
                ToolbarItem(placement: .topBarTrailing) {
                    CallButton(character: character, start: call)
                }
            }
            // Whether their messages notify you: every one ↔ none (their page has "when they reach out" too).
            ToolbarItem(placement: .topBarTrailing) {
                SidekickBell(character: character)
            }
        }
        if let space {
            ToolbarItem(placement: .topBarTrailing) {
                SpaceThreadsButton(space: space)
            }
        }
        if sizeClass != .compact, let session, session.projectId != nil || session.agentId != nil {
            ToolbarItem(placement: .topBarLeading) {
                ChatAvatars(session: session)
            }
        }
        if let session {
            // iPad and an unfolded foldable: the machine, mute, and settle as buttons. On iPhone they're in the menu
            // (iOS folds several buttons beside a title menu into an overflow menu anyway).
            if sizeClass != .compact {
                // A chat can run several VMs at once: then a button shows all of them, live, in its control panel.
                let chatVms = client.state?.vmConfigured == true ? (client.state?.vms ?? []).filter { VmKeys.chat(of: $0.key) == session.id } : []
                if chatVms.count > 1 {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            router.controlPanel = session.id
                        } label: {
                            Label("\(chatVms.count) VMs", systemImage: "square.grid.2x2")
                        }
                        .accessibilityHint("Watch all of this chat's VMs at once")
                        .accessibilityIdentifier("chat.vms")
                    }
                }
                if let vm = client.state?.vm(session.id), client.state?.vmConfigured == true {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            router.openMachine(session.id)
                        } label: {
                            Label {
                                Text(vm.setup.status == "running" ? "Setting up" : "Machine")
                            } icon: {
                                Image(systemName: "desktopcomputer")
                                    .overlay(alignment: .topTrailing) { StatusDot(kind: StatusDot.vm(vm), size: 7).offset(x: 4, y: -3) }
                            }
                        }
                        .accessibilityLabel(vm.setup.status == "running" ? "Machine, setting up" : "Machine, \(vm.status)")
                        .accessibilityHint("Watch or take over this chat's VM")
                        .accessibilityIdentifier("chat.machine")
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            router.vmFiles = router.vmFiles == session.id ? nil : session.id
                        } label: {
                            Label("Files", systemImage: router.vmFiles == session.id ? "folder.fill" : "folder")
                        }
                        .accessibilityLabel("VM files")
                        .accessibilityHint("Browse this chat's VM files and changes")
                        .accessibilityIdentifier("chat.files")
                    }
                }
                // A sidekick's chat has their bell instead.
                if showsMute, character == nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            client.perform { try await feed.setMuted(!session.muted) }
                        } label: {
                            Label(session.muted ? "Unmute" : "Mute", systemImage: session.muted ? "bell.slash.fill" : "bell")
                        }
                        .tint(session.muted ? .orange : nil)
                        .accessibilityLabel(session.muted ? "Notifications muted for this chat" : "Mute notifications for this chat")
                        .accessibilityIdentifier("chat.mute")
                    }
                }
                // A character's conversation isn't in the inbox: Start over instead of Settle. Nor is a space's chat.
                if let character {
                    ToolbarItem(placement: .topBarTrailing) {
                        StartOverButton(character: character)
                    }
                } else if space == nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            client.perform { try await feed.settle(session.settledAt == nil) }
                        } label: {
                            Label(session.settledAt == nil ? "Settle" : "Move to Inbox", systemImage: session.settledAt == nil ? "checkmark.circle" : "checkmark.circle.fill")
                        }
                        .tint(session.settledAt == nil ? nil : .green)
                        .accessibilityLabel(session.settledAt == nil ? "Settle: done for now" : "Settled. Move it back to the inbox")
                        .accessibilityIdentifier("chat.settle")
                        .sensoryFeedback(.success, trigger: session.settledAt != nil) { _, new in new }
                    }
                }
            }
            // iPhone: a new chat in one tap, from inside this one (it keeps working). Beside Back: a second button
            // beside the title menu would fold the trailing ones into an overflow menu.
            if sizeClass == .compact {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        router.newChat()
                    } label: {
                        Label("New Chat", systemImage: "square.and.pencil")
                    }
                    .accessibilityIdentifier("chat.new")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                if let character {
                    CharacterChatMenu(feed: feed, session: session, character: character, compact: sizeClass == .compact)
                } else if let space {
                    SpaceChatMenu(feed: feed, session: session, space: space, compact: sizeClass == .compact)
                } else {
                    ChatMenu(feed: feed, session: session, includeMute: sizeClass == .compact || !showsMute, compact: sizeClass == .compact, startCall: call)
                }
            }
        }
    }

    /// Mute matters once some device gets notifications: a browser with push on, or this one.
    private var showsMute: Bool {
        (client.state?.push.devices.isEmpty == false) || Notifications.shared.authorized
    }
}

/// A sidekick's bell: their messages notify you (every one, or only their reach-outs), or not. Tapping switches between
/// every message and none.
struct SidekickBell: View {
    @Environment(DexClient.self) private var client
    let character: CharacterProfile

    var body: some View {
        let level = character.notifyLevel
        Button {
            let next = level.toggled
            if next != .off { Notifications.shared.requestPermissionIfNeeded() }
            client.perform { try await client.setCharacterNotify(character, next) }
        } label: {
            Label(level == .off ? "Notifications Off" : "Notifications On", systemImage: level.symbol)
        }
        .tint(level == .off ? Color.secondary : nil)
        .contentTransition(.symbolEffect(.replace))
        .accessibilityLabel(level == .off ? "Notifications from \(character.name) are off" : "Notifications from \(character.name): \(level.label.lowercased())")
        .accessibilityHint(level == .off ? "Turns on notifications for every message" : "Turns notifications off")
        .accessibilityValue(level.rawValue)
        .accessibilityIdentifier("chat.notify")
        .sensoryFeedback(.selection, trigger: level)
    }
}

/// The title's menu: rename, a new title, and (on iPhone, where the header has no room for them) the chat's project
/// and agent.
struct ChatTitleMenu: View {
    @Environment(DexClient.self) private var client
    @Environment(Router.self) private var router
    @Environment(\.horizontalSizeClass) private var sizeClass
    let session: SessionMeta
    let rename: () -> Void

    var body: some View {
        Button(action: rename) { Label("Rename", systemImage: "pencil") }
            .accessibilityIdentifier("chat.rename")
        Button {
            TitleNaming.shared.regenerate(session.id, client: client)
        } label: { Label("Regenerate Title", systemImage: "sparkles") }
            .disabled(TitleNaming.shared.isNaming(session.id))
            .accessibilityIdentifier("chat.regenerate")
        if sizeClass == .compact {
            if let project = client.state?.project(session.projectId) {
                Button { router.open(.project(project.id), compact: true) } label: { Label("\(project.name) Project", systemImage: "shippingbox") }
                    .accessibilityIdentifier("chat.project")
            }
            if let agent = client.state?.agent(session.agentId) {
                Button { router.open(.agent(agent.id), compact: true) } label: { Label("\(agent.name) Agent", systemImage: AgentIcons.symbol(agent.icon)) }
                    .accessibilityIdentifier("chat.agent")
            }
        }
    }
}

/// The chat's project and agent, each opening its Library page.
struct ChatAvatars: View {
    @Environment(DexClient.self) private var client
    @Environment(Router.self) private var router
    let session: SessionMeta

    var body: some View {
        HStack(spacing: 6) {
            if let project = client.state?.project(session.projectId) {
                Button { router.open(.project(project.id), compact: false) } label: {
                    AgentAvatar(icon: project.icon, color: project.color, image: project.image, size: 28)
                }
                .buttonStyle(.plain)
                .hoverEffect(.lift)
                .accessibilityLabel("\(project.name) project")
                .accessibilityIdentifier("chat.project")
            }
            if let agent = client.state?.agent(session.agentId) {
                Button { router.open(.agent(agent.id), compact: false) } label: {
                    AgentAvatar(icon: agent.icon, color: agent.color, size: 28)
                }
                .buttonStyle(.plain)
                .hoverEffect(.lift)
                .accessibilityLabel("\(agent.name) agent")
                .accessibilityIdentifier("chat.agent")
            }
        }
        .padding(.horizontal, 4)
    }
}

/// The chat's ⋯ menu: a new title, settle or back to the inbox, snooze (with when each option wakes it), mute, delete.
struct ChatMenu: View {
    @Environment(DexClient.self) private var client
    @Environment(Router.self) private var router
    let feed: ChatFeed
    let session: SessionMeta
    var includeMute = true
    /// iPhone: the menu also holds the machine and Settle.
    var compact = false
    var startCall: (() -> Void)? = nil
    @State private var confirmDelete = false

    var body: some View {
        let place = Inbox.place(of: session)
        Menu {
            if let startCall {
                Button(action: startCall) { Label("Voice Call", systemImage: "phone") }
                    .disabled(!client.isConnected)
                    .accessibilityIdentifier("chat.menu.call")
                Divider()
            }
            if compact, let vm = client.state?.vm(session.id), client.state?.vmConfigured == true {
                Button { router.openMachine(session.id) } label: {
                    Label("Machine", systemImage: "desktopcomputer")
                    Text(vm.setup.status == "running" ? "Setting up" : vm.status.capitalized)
                }
                .accessibilityIdentifier("chat.menu.machine")
                let count = (client.state?.vms ?? []).filter { VmKeys.chat(of: $0.key) == session.id }.count
                if count > 1 {
                    Button { router.controlPanel = session.id } label: {
                        Label("All \(count) VMs", systemImage: "square.grid.2x2")
                    }
                    .accessibilityIdentifier("chat.menu.vms")
                }
                Button { router.vmFiles = session.id } label: { Label("Files", systemImage: "folder") }
                    .accessibilityIdentifier("chat.menu.files")
                Divider()
            }
            if place == .settled {
                Button { client.perform { try await feed.settle(false) } } label: { Label("Move to Inbox", systemImage: "tray.and.arrow.up") }
                    .accessibilityIdentifier("chat.menu.settle")
            } else {
                Button { client.perform { try await feed.settle(true) } } label: { Label("Settle", systemImage: "checkmark.circle") }
                    .accessibilityIdentifier("chat.menu.settle")
            }
            Button { TitleNaming.shared.regenerate(session.id, client: client) } label: { Label("Regenerate Title", systemImage: "sparkles") }
            // To come back to it later (once there's a reply to come back to).
            if session.repliedAt != nil, !session.unread {
                Button {
                    // Out of the chat first: while it's on screen, the agent marks it read again.
                    router.chatSelection = nil
                    client.closeChat(session.id)
                    client.perform { try await client.markUnread(session.id) }
                } label: { Label("Mark as Unread", systemImage: "envelope.badge") }
                    .accessibilityIdentifier("chat.menu.unread")
            }
            Button { router.switcherOpen = true } label: { Label("Switch Chat…", systemImage: "rectangle.stack") }
                .accessibilityIdentifier("chat.menu.switch")
            if Router.canOpenWindows {
                Button { Router.openInNewWindow(session.id) } label: { Label("Open in New Window", systemImage: "macwindow.badge.plus") }
            }
            if place == .snoozed, let until = session.snoozedUntil {
                Button { client.perform { try await feed.snooze(until: nil) } } label: {
                    Label("Unsnooze (\(Inbox.snoozedLabel(until)))", systemImage: "alarm.waves.left.and.right")
                }
                .accessibilityIdentifier("chat.unsnooze")
            }
            Section("Snooze Until") {
                ForEach(Inbox.snoozeOptions()) { option in
                    Button { client.perform { try await feed.snooze(until: option.at.timeIntervalSince1970 * 1000) } } label: {
                        // A Label and a Text: the menu shows the Text as the item's subtitle (inside the Label it was dropped).
                        Label(option.label, systemImage: "moon.zzz")
                        Text(snoozeTime(option.at))
                    }
                }
            }
            if includeMute {
                Button { client.perform { try await feed.setMuted(!session.muted) } } label: {
                    session.muted ? Label("Unmute Notifications", systemImage: "bell") : Label("Mute Notifications", systemImage: "bell.slash")
                }
                .accessibilityIdentifier("chat.menu.mute")
            }
            Divider()
            Button(role: .destructive) { confirmDelete = true } label: { Label("Delete Chat", systemImage: "trash") }
                .accessibilityIdentifier("chat.menu.delete")
        } label: {
            if compact, session.settledAt != nil {
                Label("More (settled)", systemImage: "checkmark.circle.fill")
            } else {
                Label("More", systemImage: "ellipsis")
            }
        }
        .accessibilityIdentifier("chat.menu")
        .confirmationDialog("Delete “\(session.title)”?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete Chat", role: .destructive) {
                router.chatSelection = nil
                client.perform {
                    try await feed.delete()
                    Drafts.shared.discard(feed.sessionId)
                }
            }
        } message: {
            Text("Its messages, files, and VM are deleted too.")
        }
    }
}

/// The bottom of a chat: a note when the model's subscription isn't connected, the queue, and the composer.
struct ChatComposerArea: View {
    @Environment(DexClient.self) private var client
    @Environment(Router.self) private var router
    let feed: ChatFeed
    let session: SessionMeta?
    var character: CharacterProfile? = nil
    var space: SpaceProfile? = nil
    let composer: ComposerModel
    var onVoiceCall: (() -> Void)? = nil
    var voiceCallLabel: String = "Start Voice Call"
    let send: (String, [ChatAttachment]) async throws -> Void

    var body: some View {
        VStack(spacing: 8) {
            // A conversation from before they started over: still theirs, no longer the one in the list.
            if let character, character.sessionId != feed.sessionId {
                Button {
                    router.openChat(character.sessionId)
                } label: {
                    Label("An earlier conversation with \(character.name). Go to the current one", systemImage: "clock.arrow.circlepath")
                        .font(.caption)
                        .multilineTextAlignment(.leading)
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("chat.character.current")
            }
            if let session, let state = client.state, state.connectedProviders[client.catalog.provider(of: session.model)] != true {
                Button {
                    router.openSettings(.models)
                } label: {
                    Label("Connect \(ModelCatalog.providerName(client.catalog.provider(of: session.model))) to get answers, or pick another model", systemImage: "key.fill")
                        .font(.caption)
                        .multilineTextAlignment(.leading)
                }
                .buttonStyle(.borderless)
                .tint(.orange)
                .accessibilityIdentifier("chat.connectNote")
            }
            QueuePanel(feed: feed)
            Composer(
                model: composer,
                placeholder: feed.transcript.running ? "Queue a follow-up…" : character.map { "Message \($0.name)…" } ?? (space != nil ? "Tell Dex what to work on…" : "Message Dex, or / for skills…"),
                running: feed.transcript.running,
                disabled: !client.isConnected,
                onSend: send,
                onStop: { try await feed.abort() },
                onVoiceCall: onVoiceCall,
                voiceCallLabel: voiceCallLabel
            ) {
                if let session {
                    ModelPickerButton(model: session.model, thinking: session.thinking) { model, thinking in
                        client.perform { try await feed.configure(model: model, thinking: thinking) }
                    }
                    // Takes effect from the next model request, also mid-run.
                    McpPickerButton(selected: session.mcpServers) { servers in
                        client.perform { try await feed.configure(mcpServers: servers) }
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .frame(maxWidth: 800)
        .frame(maxWidth: .infinity)
    }
}

extension View {
    /// The title's menu, only where there is one: an empty menu still shows its chevron.
    @ViewBuilder
    func toolbarTitleMenu<Content: View>(if enabled: Bool, @ViewBuilder content: () -> Content) -> some View {
        if enabled { toolbarTitleMenu(content: content) } else { self }
    }
}
