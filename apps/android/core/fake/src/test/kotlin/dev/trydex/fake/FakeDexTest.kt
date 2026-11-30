package dev.trydex.fake

import com.google.common.truth.Truth.assertThat
import com.google.common.truth.Truth.assertWithMessage
import dev.trydex.core.client.AgentConnection
import dev.trydex.core.client.ConnectionStatus
import dev.trydex.core.client.DexApi
import dev.trydex.core.client.DexSession
import dev.trydex.core.client.DexUploads
import dev.trydex.core.client.DexUser
import dev.trydex.core.client.asRpc
import dev.trydex.core.model.AgentProfile
import dev.trydex.core.model.CharacterProfile
import dev.trydex.core.model.Characters
import dev.trydex.core.model.ClientMessages
import dev.trydex.core.model.DisplayItem
import dev.trydex.core.model.ModelProvider
import dev.trydex.core.model.ModelRegistry
import dev.trydex.core.model.ProjectProfile
import dev.trydex.core.model.ProjectRepo
import dev.trydex.core.model.ServerMessage
import dev.trydex.core.model.SpaceUpdate
import dev.trydex.core.model.Spaces
import dev.trydex.core.model.ThreadStatus
import dev.trydex.core.model.ThinkingLevel
import dev.trydex.core.model.ToolCallBlock
import dev.trydex.core.model.TranscriptReducer
import dev.trydex.core.model.TranscriptState
import dev.trydex.core.model.displayItems
import dev.trydex.openui.DexLibrary
import dev.trydex.openui.OpenUIParser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Test

/** FakeDex speaks the protocol the real client expects, and its scripted UIs are valid OpenUI Lang. */
class FakeDexTest {
    private val fake = FakeDex(chunkMs = 1)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @After fun stop() {
        scope.cancel()
        fake.close()
    }

    @Test fun scriptedProgramsParseCleanly() {
        val parser = OpenUIParser(DexLibrary.catalog)
        for (program in listOf(Scripts.DASHBOARD, Scripts.FORM)) {
            val result = parser.parse(program)
            assertWithMessage(result.meta.errors.joinToString { it.message }).that(result.meta.errors).isEmpty()
            assertThat(result.root).isNotNull()
            assertThat(result.meta.unresolved).isEmpty()
        }
    }

    @Test fun connectsChatsAndStreams() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        var transcript = TranscriptState.Empty
        scope.launch { connection.messages.collect { message -> if (message.sessionId != null) transcript = reduce(transcript, message) } }
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        assertThat(connection.state.value!!.sessions.map { it.title }).contains("Weekly metrics dashboard")

        val session = api.createSession(null, null, agentId = "researcher", mcpServers = null, projectId = null)
        assertThat(session.agentId).isEqualTo("researcher")
        connection.send(ClientMessages.subscribe(session.id))
        api.sendMessage(session.id, "Make me a dashboard chart")
        withTimeout(10_000) {
            while (!(transcript.loaded && !transcript.running && transcript.entries.size >= 5)) kotlinx.coroutines.delay(20)
        }
        val items = displayItems(transcript)
        assertThat(items.first()).isInstanceOf(DisplayItem.User::class.java)
        val reply = items.last() as DisplayItem.Assistant
        assertThat(reply.messages.flatMap { it.content }.filterIsInstance<ToolCallBlock>().map { it.name }).containsExactly("load_ui_guide", "render_ui").inOrder()
        // The title came from the first message, and the chat isn't busy any more.
        val meta = connection.state.value!!.session(session.id)!!
        assertThat(meta.title).isEqualTo("Make me a dashboard chart")
        assertThat(meta.busy).isFalse()
        connection.stop()
    }

    @Test fun sendsAttachments() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        var transcript = TranscriptState.Empty
        scope.launch { connection.messages.collect { message -> if (message.sessionId != null) transcript = reduce(transcript, message) } }
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        val session = DexSession(url.toString(), fake.token, DexUser(FakeData.USER_ID, FakeData.LOGIN), Long.MAX_VALUE)
        val photo = DexUploads.upload(OkHttpClient(), session, byteArrayOf(1, 2, 3), "shot.png", "image/png")
        val report = DexUploads.upload(OkHttpClient(), session, "%PDF".toByteArray(), "report.pdf", "application/pdf")
        assertThat(photo.kind).isEqualTo("image")
        assertThat(report.kind).isEqualTo("text")
        val song = DexUploads.upload(OkHttpClient(), session, byteArrayOf(1, 2, 3, 4), "song.mp3", "audio/mpeg")
        assertThat(song.kind).isEqualTo("file")
        assertThat(song.size).isEqualTo(4L)
        val refused = runCatching { DexUploads.upload(OkHttpClient(), session, byteArrayOf(0), "a.exe", "application/octet-stream") }.exceptionOrNull()
        assertThat(refused!!.message).isEqualTo("Dex can't store .exe files.")

        val chat = api.createSession(null, null, agentId = null, mcpServers = null, projectId = null)
        connection.send(ClientMessages.subscribe(chat.id))
        api.sendMessage(chat.id, "", listOf(photo, report, song))
        withTimeout(10_000) { while (displayItems(transcript).none { it is DisplayItem.User }) kotlinx.coroutines.delay(20) }
        val sent = displayItems(transcript).first { it is DisplayItem.User } as DisplayItem.User
        assertThat(sent.text).isEmpty()
        assertThat(sent.files.map { it.name }).containsExactly("shot.png", "report.pdf", "song.mp3").inOrder()
        assertThat(sent.files.last().key).endsWith(".mp3")
        assertThat(sent.imageParts).hasSize(1)
        assertThat(fake.calls.last { it.first == "sendMessage" }.second).hasSize(3)
        // A chat named after its files when the message has no text.
        assertThat(connection.state.value!!.session(chat.id)!!.title).isEqualTo("shot.png and 2 more")
        connection.stop()
    }

    @Test fun queuesWhileBusyAndAnswersErrors() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        val queues = mutableListOf<ServerMessage.Queue>()
        scope.launch { connection.messages.collect { if (it is ServerMessage.Queue) queues += it } }
        connection.send(ClientMessages.subscribe("chat-research"))
        api.sendMessage("chat-research", "Explain HNSW")
        api.sendMessage("chat-research", "And IVF?")
        withTimeout(5_000) { while (queues.none { it.items.isNotEmpty() }) kotlinx.coroutines.delay(10) }
        assertThat(queues.last { it.items.isNotEmpty() }.items.single().text).isEqualTo("And IVF?")
        val error = runCatching { api.snooze("chat-research", 1L) }.exceptionOrNull()
        assertThat(error!!.message).isEqualTo("Pick a time in the next year.")
        connection.stop()
    }

    @Test fun savesProjectsAndAgents() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }

        // A new project gets an id from its name; owner/repo becomes a clone URL.
        val created = api.saveProject(DexApi.projectDraft(ProjectProfile(id = "", name = "My App", repos = listOf(ProjectRepo("octocat/app")), image = "data:image/png;base64,AAAA")))
        assertThat(created.id).startsWith("my-app-")
        assertThat(created.repos.single().url).isEqualTo("https://github.com/octocat/app.git")
        // No picture clears it; leaving the field out keeps it.
        assertThat(api.saveProject(DexApi.projectDraft(created.copy(image = null))).image).isNull()
        api.saveProject(DexApi.projectDraft(created))
        val kept = DexApi.projectDraft(created.copy(description = "Changed")).toMutableMap().apply { remove("image") }
        assertThat(api.saveProject(JsonObject(kept)).image).isEqualTo("data:image/png;base64,AAAA")
        assertThat(runCatching { api.saveProject(DexApi.projectDraft(ProjectProfile(id = "", name = " "))) }.exceptionOrNull()!!.message).isEqualTo("Give the project a name.")

        // Deleting a project keeps its chats, without the project.
        api.deleteProject("dex-web")
        withTimeout(5_000) { while (connection.state.value!!.project("dex-web") != null) kotlinx.coroutines.delay(10) }
        assertThat(connection.state.value!!.sessions.none { it.projectId == "dex-web" }).isTrue()

        val agent = api.saveAgent(DexApi.agentDraft(AgentProfile(id = "", name = "Triage", thinking = ThinkingLevel.High, mcpServers = listOf("github"))))
        assertThat(agent.id).startsWith("triage-")
        assertThat(agent.thinking).isEqualTo(ThinkingLevel.High)
        assertThat(api.searchGitHubRepos("", "acme").map { it.fullName }).containsExactly("acme/api")
        connection.stop()
    }

    @Test fun vmFilesBrowseAndDiff() = runBlocking<Unit> {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }

        val work = api.vmDirectory("chat-tests")!!
        assertThat(work.path).isEqualTo("/home/user/work")
        assertThat(work.entries.map { it.name }).containsExactly("dex", "notes.txt").inOrder()
        // Folders first; a deleted file isn't on disk any more.
        val repo = api.vmDirectory("chat-tests", "/home/user/work/dex")!!
        assertThat(repo.entries.first().directory).isTrue()
        assertThat(repo.entries.map { it.name }).doesNotContain("docs")
        val changes = api.vmChanges("chat-tests")!!
        assertThat(changes.repositories).containsExactly("/home/user/work/dex")
        assertThat(changes.changes.map { it.letter }).containsExactly("M", "M", "A", "D", "U")
        val server = api.vmFile("chat-tests", "/home/user/work/dex/src/server.ts")!!
        assertThat(server.change).isEqualTo("modified")
        assertThat(server.before).isNotEqualTo(server.content)
        assertThat(api.vmFile("chat-tests", "/home/user/work/dex/.env")!!.content).isNull()
        // A stopped VM isn't woken to look.
        assertThat(api.vmDirectory("chat-dashboard")).isNull()
        connection.stop()
    }

    @Test fun charactersLiveInTheirOwnConversations() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        val seeded = connection.state.value!!
        assertThat(seeded.characters.map { it.name }).containsExactly("Muse", "Atlas").inOrder()
        assertThat(seeded.chats.none { it.characterId != null }).isTrue()
        assertThat(api.characterMemory("muse")).contains("space cats")

        // Seeded with ready-made looks, as the demo shows them.
        assertThat(seeded.characters.all { it.image!!.startsWith("data:image/png;base64,") && it.look != null }).isTrue()

        // Creating one starts their conversation, titled with their name; a template brings its look.
        val draft = Characters.TEMPLATES.first { it.key == "rex" }.applyTo(CharacterProfile("", thinking = ThinkingLevel.Low))
        val rex = api.saveCharacter(DexApi.characterDraft(draft, picture = true))
        assertThat(rex.id).startsWith("rex-")
        assertThat(rex.look).isEqualTo(Characters.preset("rex")!!.look)
        assertThat(rex.image).isEqualTo(Characters.preset("rex")!!.dataUrl)
        withTimeout(5_000) { while (connection.state.value!!.session(rex.sessionId) == null) kotlinx.coroutines.delay(10) }
        val chat = connection.state.value!!.session(rex.sessionId)!!
        assertThat(chat.characterId).isEqualTo(rex.id)
        assertThat(chat.title).isEqualTo("Rex")
        assertThat(runCatching { api.saveCharacter(DexApi.characterDraft(draft.copy(name = " "), picture = false)) }.exceptionOrNull()!!.message).isEqualTo("Give your sidekick a name.")

        // Renaming renames the conversation; leaving the picture and look out keeps them.
        val renamed = api.saveCharacter(DexApi.characterDraft(rex.copy(name = "Coach Rex", image = null, look = null), picture = false))
        assertThat(renamed.image).isEqualTo(rex.image)
        assertThat(renamed.look).isEqualTo(rex.look)
        withTimeout(5_000) { while (connection.state.value!!.session(rex.sessionId)?.title != "Coach Rex") kotlinx.coroutines.delay(10) }
        // A look without a shape (from an older app) keeps Rex's, in its color, and always has the finish older apps
        // show pictures for.
        val older = DexApi.characterDraft(rex.copy(look = rex.look!!.copy(skin = "teal")), picture = true).let { draft ->
            JsonObject(draft + ("look" to JsonObject(draft["look"]!!.jsonObject - "shape" - "finish")))
        }
        val kept = api.saveCharacter(older).look!!
        assertThat(kept.shape).isEqualTo(rex.look!!.shape)
        assertThat(kept.skin).isEqualTo("teal")
        assertThat(kept.finish).isEqualTo(101)
        // A photo replaces the look; null removes the picture.
        val photo = api.saveCharacter(DexApi.characterDraft(rex.copy(image = "data:image/webp;base64,AAAA", look = null), picture = true))
        assertThat(photo.look).isNull()
        assertThat(photo.image).isEqualTo("data:image/webp;base64,AAAA")
        assertThat(api.saveCharacter(DexApi.characterDraft(rex.copy(image = null, look = null), picture = true)).image).isNull()

        // Start over: a new conversation; the old one never got a message, so it goes.
        val restarted = api.restartCharacter(rex.id)
        assertThat(restarted.sessionId).isNotEqualTo(rex.sessionId)
        withTimeout(5_000) { while (connection.state.value!!.session(rex.sessionId) != null) kotlinx.coroutines.delay(10) }
        // Muse's had messages: it stays, as an earlier conversation.
        val muse = api.restartCharacter("muse")
        withTimeout(5_000) { while (connection.state.value!!.session(muse.sessionId) == null) kotlinx.coroutines.delay(10) }
        assertThat(Characters.conversations(connection.state.value!!, muse).map { it.id }).containsAtLeast(muse.sessionId, "chat-muse", "chat-muse-earlier")

        api.saveCharacterMemory("muse", "- Likes space cats.")
        assertThat(api.characterMemory("muse")).isEqualTo("- Likes space cats.")
        api.saveCharacterMemory("muse", "")
        assertThat(api.characterMemory("muse")).isEmpty()

        // Deleting keeps their conversations, as ordinary chats (the untouched new one goes).
        api.deleteCharacter("muse")
        withTimeout(5_000) { while (connection.state.value!!.character("muse") != null) kotlinx.coroutines.delay(10) }
        val after = connection.state.value!!
        assertThat(after.chats.map { it.id }).containsAtLeast("chat-muse", "chat-muse-earlier")
        assertThat(after.session(muse.sessionId)).isNull()
        assertThat(runCatching { api.characterMemory("muse") }.exceptionOrNull()!!.message).isEqualTo("That sidekick no longer exists.")
        connection.stop()
    }

    @Test fun spacesStartThreadsThatReportBack() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        val seeded = connection.state.value!!
        val launch = seeded.space(FakeData.SPACE)!!
        // Its chats live under it, one thread in each state.
        assertThat(seeded.chats.none { it.spaceId != null }).isTrue()
        assertThat(Spaces.grouped(Spaces.threads(launch, seeded.sessions), seeded.access.pending).map { it.first })
            .containsExactly(ThreadStatus.NeedsYou, ThreadStatus.Working, ThreadStatus.Failed, ThreadStatus.Done).inOrder()
        assertThat(api.spaceNotes(launch.id)).contains("Ledger")

        // Creating one opens its coordinator's chat; telling it what to do starts a thread that reports back there.
        assertThat(runCatching { api.saveSpace(DexApi.spaceDraft(null, " ", "", null)) }.exceptionOrNull()!!.message).isEqualTo("Give the space a name.")
        val space = api.saveSpace(DexApi.spaceDraft(null, "Docs", "Better docs", "dex-web"))
        withTimeout(5_000) { while (connection.state.value!!.session(space.sessionId) == null) kotlinx.coroutines.delay(10) }
        assertThat(connection.state.value!!.coordinatedSpace(connection.state.value!!.session(space.sessionId))?.id).isEqualTo(space.id)
        var transcript = TranscriptState.Empty
        scope.launch { connection.messages.collect { message -> if (message.sessionId == space.sessionId) transcript = reduce(transcript, message) } }
        connection.send(ClientMessages.subscribe(space.sessionId))
        api.sendMessage(space.sessionId, "Write a getting started guide")
        withTimeout(10_000) { while (connection.state.value!!.sessions.none { it.spaceId == space.id && it.id != space.sessionId }) kotlinx.coroutines.delay(10) }
        val thread = Spaces.threads(space, connection.state.value!!.sessions).single()
        assertThat(thread.title).isEqualTo("Write a getting started guide")
        assertThat(thread.muted).isTrue()
        assertThat(thread.projectId).isEqualTo("dex-web")
        withTimeout(10_000) {
            while (transcript.entries.none { entry -> entry.model.orEmpty().any { (it as? dev.trydex.core.model.UserMessage)?.text?.let(Spaces::parseUpdates) != null } }) kotlinx.coroutines.delay(10)
        }
        val update = transcript.entries.flatMap { it.model.orEmpty() }.firstNotNullOf { (it as? dev.trydex.core.model.UserMessage)?.text?.let(Spaces::parseUpdates) }.single()
        assertThat(update.threadId).isEqualTo(thread.id)
        assertThat(update.outcome).isEqualTo(SpaceUpdate.Outcome.Finished)

        // Editing keeps its chat; deleting takes the chat and the threads with it.
        assertThat(api.saveSpace(DexApi.spaceDraft(space.id, "Docs site", "", null)).sessionId).isEqualTo(space.sessionId)
        withTimeout(5_000) { while (connection.state.value!!.session(space.sessionId)?.title != "Docs site") kotlinx.coroutines.delay(10) }
        api.deleteSpace(space.id)
        withTimeout(5_000) { while (connection.state.value!!.space(space.id) != null) kotlinx.coroutines.delay(10) }
        assertThat(connection.state.value!!.sessions.none { it.spaceId == space.id || it.id == space.sessionId }).isTrue()
        connection.stop()
    }

    @Test fun unreadReadAndPush() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        suspend fun until(check: (dev.trydex.core.model.DexState) -> Boolean) = withTimeout(5_000) { while (!check(connection.state.value!!)) kotlinx.coroutines.delay(10) }
        val seeded = connection.state.value!!
        // Atlas reached out on his own and you haven't seen it; his check-in is a scheduled note in his chat.
        assertThat(seeded.session("chat-atlas")!!.unread).isTrue()
        assertThat(seeded.session("chat-atlas")!!.lastReply).isEqualTo(FakeData.ATLAS_CHECK_IN)
        assertThat(seeded.character("atlas")!!.notifyLevel).isEqualTo(dev.trydex.core.model.SidekickNotify.Reachouts)
        assertThat(seeded.session("chat-muse")!!.unread).isFalse()

        api.markSessionRead("chat-atlas")
        until { !it.session("chat-atlas")!!.unread }
        api.markSessionUnread("chat-atlas")
        until { it.session("chat-atlas")!!.unread }
        // Showing a chat (presence) marks it read, as the agent does.
        connection.send(ClientMessages.presence(true, "chat-atlas"))
        until { !it.session("chat-atlas")!!.unread }

        // A check-in while you look elsewhere comes in unread, with its words.
        connection.send(ClientMessages.presence(false, null))
        fake.checkIn("chat-muse", "Ask how the game is going", "How's Purrlanet coming along?")
        until { it.session("chat-muse")!!.unread }
        assertThat(connection.state.value!!.session("chat-muse")!!.lastReply).isEqualTo("How's Purrlanet coming along?")

        // The app's push token: registered (upserted by token), its kinds changed, tested, and removed.
        val token = "fcm-token-" + "x".repeat(40)
        val id = api.registerNativePush("android", token, null, "Pixel 9 · Android app")
        assertThat(api.registerNativePush("android", token, null, "Pixel 9 · Android app")).isEqualTo(id)
        until { it.push.devices.any { device -> device.id == id } }
        val device = connection.state.value!!.push.devices.single { it.id == id }
        assertThat(device.platform).isEqualTo("android")
        assertThat(device.kinds.first()).isEqualTo("sidekick")
        api.pushUpdate(id, kinds = listOf("sidekick"), onlyWhenAway = false)
        until { it.push.devices.single { device -> device.id == id }.kinds == listOf("sidekick") }
        assertThat(connection.state.value!!.push.devices.single { it.id == id }.onlyWhenAway).isFalse()
        assertThat(api.pushTest(id)).isNull()
        assertThat(runCatching { api.registerNativePush("android", "short", null, "x") }.exceptionOrNull()!!.message).isEqualTo("That isn't a push token.")
        api.pushUnsubscribe(id)
        until { it.push.devices.none { device -> device.id == id } }
        connection.stop()
    }

    @Test fun commandCodeConnectsAndItsModelsFollowTheKey() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        suspend fun until(check: (dev.trydex.core.model.DexState) -> Boolean) = withTimeout(5_000) { while (!check(connection.state.value!!)) kotlinx.coroutines.delay(10) }
        // Not connected in the demo, so its models aren't listed.
        val seeded = connection.state.value!!
        assertThat(seeded.commandcode.connected).isFalse()
        assertThat(seeded.connectedProviders[ModelProvider.CommandCode]).isFalse()
        assertThat(api.modelCatalog().models.none { it.provider == "commandcode" }).isTrue()

        assertThat(api.connectCommandCode("  ").error).isEqualTo("Paste your Command Code API key.")
        assertThat(api.connectCommandCode("bad").ok).isFalse()
        val connected = api.connectCommandCode("cc_live_0123456789abcd")
        assertThat(connected.ok).isTrue()
        assertThat(connected.note).isEqualTo("3 models on your plan are in the model menu.")
        until { it.commandcode.connected }
        val state = connection.state.value!!
        assertThat(state.commandcode.keyHint).isEqualTo("cc_l…abcd")
        assertThat(state.models!!.version).isNotEqualTo(seeded.models!!.version)
        val catalog = api.modelCatalog()
        assertThat(catalog.version).isEqualTo(state.models!!.version)
        val registry = ModelRegistry()
        assertThat(registry.install(catalog)).isTrue()
        assertThat(registry.of(ModelProvider.CommandCode).map { it.name }).containsExactly("DeepSeek V4.1 Flash", "Claude Haiku 5.5", "Devstral 3").inOrder()
        assertThat(registry.providerOf("commandcode/deepseek/deepseek-v4.1-flash")).isEqualTo(ModelProvider.CommandCode)

        api.disconnectCommandCode()
        until { !it.commandcode.connected }
        assertThat(connection.state.value!!.commandcode.keyHint).isNull()
        val after = api.modelCatalog()
        assertThat(after.models.none { it.provider == "commandcode" }).isTrue()
        assertThat(registry.install(after)).isTrue()
        assertThat(registry.of(ModelProvider.CommandCode)).isEmpty()
        connection.stop()
    }

    @Test fun openRouterListsItsFreeModelsAndConnectsAKey() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        suspend fun until(check: (dev.trydex.core.model.DexState) -> Boolean) = withTimeout(5_000) { while (!check(connection.state.value!!)) kotlinx.coroutines.delay(10) }
        // Connected in the demo, after the other subscriptions.
        val seeded = connection.state.value!!
        assertThat(seeded.openrouter.keyHint).isEqualTo("sk-o…3f9a")
        assertThat(seeded.connectedProviders[ModelProvider.OpenRouter]).isTrue()
        val registry = ModelRegistry()
        assertThat(registry.install(api.modelCatalog())).isTrue()
        val models = registry.of(ModelProvider.OpenRouter)
        assertThat(models.map { it.name }).containsExactly("Crouton Alpha", "Nemotron 3.5 Lightning", "Qwen3.8 Coder").inOrder()
        assertThat(models.all { it.free && it.releasedAt != null }).isTrue()
        assertThat(registry.providerOf("openrouter/stealth/crouton-alpha")).isEqualTo(ModelProvider.OpenRouter)

        api.disconnectOpenRouter()
        until { !it.openrouter.connected }
        assertThat(connection.state.value!!.openrouter.keyHint).isNull()
        // Its models stay listed without a key: the menu offers to connect it.
        assertThat(connection.state.value!!.models!!.version).isEqualTo(seeded.models!!.version)
        assertThat(api.modelCatalog().models.count { it.provider == "openrouter" }).isEqualTo(3)

        assertThat(api.connectOpenRouter("  ").error).isEqualTo("Paste your OpenRouter API key.")
        assertThat(api.connectOpenRouter("two words").error).isEqualTo("That doesn't look like an OpenRouter API key.")
        assertThat(api.connectOpenRouter("bad").ok).isFalse()
        val connected = api.connectOpenRouter("sk-or-v1-0123456789abcd")
        assertThat(connected.ok).isTrue()
        assertThat(connected.note).isEqualTo("3 free models are in the model menu.")
        until { it.openrouter.connected }
        assertThat(connection.state.value!!.openrouter.keyHint).isEqualTo("sk-o…abcd")
        connection.stop()
    }

    @Test fun usageAtAGlance() = runBlocking {
        val url = fake.start()
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        val glance = api.usageGlance()
        // Most used first: OpenCode Go's month, in the amber.
        assertThat(glance.top!!.window).isEqualTo("Month")
        assertThat(glance.meters.map { it.percent }).isInOrder(Comparator.reverseOrder<Double>())
        assertThat(glance.meters.map { it.provider }.toSet()).containsExactly("opencode-go", "commandcode", "openrouter")
        assertThat(glance.summary).isEqualTo("OpenCode Go · Month · 84%")
        assertThat(glance.meters.last { it.provider == "commandcode" }.detail).isEqualTo("$3.40 of $20")
        connection.stop()
    }

    @Test fun sidekicksForTheWidgets() = runBlocking<Unit> {
        val url = fake.start()
        val session = DexSession(url.toString(), fake.token, DexUser(FakeData.USER_ID, FakeData.LOGIN), Long.MAX_VALUE)
        val full = dev.trydex.core.client.DexSidekicks.fetch(OkHttpClient(), session)
        assertThat(full.unread).isEqualTo(2)
        assertThat(full.sidekicks.map { it.name }).containsExactly("Muse", "Atlas").inOrder()
        assertThat(full.sidekick("atlas")!!.unread).isTrue()
        assertThat(full.sidekick("atlas")!!.image).startsWith("data:image/png;base64,")
        val light = dev.trydex.core.client.DexSidekicks.fetch(OkHttpClient(), session, images = false)
        assertThat(light.sidekicks.all { it.image == null }).isTrue()
        assertThat(light.sidekick("atlas")!!.lastReply).isEqualTo(FakeData.ATLAS_CHECK_IN)
        val signedOut = runCatching { dev.trydex.core.client.DexSidekicks.fetch(OkHttpClient(), session.copy(token = "nope")) }.exceptionOrNull()
        assertThat((signedOut as dev.trydex.core.client.SidekicksException).status).isEqualTo(401)
    }

    @Test fun aCallWithASidekick() = runBlocking<Unit> {
        val url = fake.start()
        val session = DexSession(url.toString(), fake.token, DexUser(FakeData.USER_ID, FakeData.LOGIN), Long.MAX_VALUE)
        val connection = AgentConnection(OkHttpClient(), url, FakeData.USER_ID, { fake.token }, scope)
        val api = DexApi(connection.asRpc())
        var transcript = TranscriptState.Empty
        scope.launch { connection.messages.collect { message -> if (message.sessionId == "chat-muse") transcript = reduce(transcript, message) } }
        connection.start()
        withTimeout(5_000) { connection.status.first { it == ConnectionStatus.Connected } }
        connection.send(ClientMessages.subscribe("chat-muse"))
        // A sidekick's voice: none chosen is the one from their id; saving one keeps it (legacy M2 normalizes to Reverb), and null goes back.
        assertThat(connection.state.value!!.character("muse")!!.voice).isNull()
        val muse = connection.state.value!!.character("muse")!!
        assertThat(api.saveCharacter(DexApi.characterDraft(muse.copy(voice = "M2"), picture = false)).voice).isEqualTo("en_male_narrator_1")
        assertThat(api.saveCharacter(DexApi.characterDraft(muse.copy(voice = "en_female_whisper"), picture = false)).voice).isEqualTo("en_female_whisper")
        assertThat(api.saveCharacter(DexApi.characterDraft(muse.copy(voice = null), picture = false)).voice).isNull()

        // Custom cloned voice CRUD & cross-sidekick messaging.
        val codes = dev.trydex.core.model.VoiceCodec.encodeCodesB64(IntArray(dev.trydex.core.model.VoiceCodec.CODEBOOKS * dev.trydex.core.model.VoiceCodec.MIN_FRAMES) { it % 1024 })
        val savedVoice = api.saveVoice(dev.trydex.core.model.CustomVoiceDraft(name = "Studio", language = dev.trydex.core.model.ReverbLanguage.En, transcript = "Testing one two three.", frames = dev.trydex.core.model.VoiceCodec.MIN_FRAMES, speechFrames = 70, codesB64 = codes))
        assertThat(savedVoice.id).startsWith("custom-")
        assertThat(api.listVoices().map { it.id }).contains(savedVoice.id)
        assertThat(api.getVoice(savedVoice.id)?.codesB64).isEqualTo(codes)
        assertThat(api.saveCharacter(DexApi.characterDraft(muse.copy(voice = savedVoice.id), picture = false)).voice).isEqualTo(savedVoice.id)
        api.deleteVoice(savedVoice.id)
        assertThat(api.listVoices()).isEmpty()
        val relay = api.messageSidekick("atlas", "Check the release checklist")?.toString().orEmpty()
        assertThat(relay).contains("atlas")

        // Spoken words get a spoken reply, every sentence of which the fake's phonemes endpoint can say.
        api.sendMessage("chat-muse", "what are we making", spoken = true)
        assertThat(fake.spoken).containsExactly("what are we making")
        withTimeout(10_000) { while (dev.trydex.core.model.Voices.latestReply(transcript)?.done != true) kotlinx.coroutines.delay(20) }
        val reply = dev.trydex.core.model.Voices.latestReply(transcript)!!
        val phonemes = dev.trydex.core.client.DexVoice.phonemes(OkHttpClient(), session, reply.text)
        assertThat(phonemes.sentences).hasSize(2)
        assertThat(phonemes.sentences.all { it.utterances.isNotEmpty() }).isTrue()
        // Ones it doesn't know have nothing to say; Muse's greeting it knows whole.
        assertThat(dev.trydex.core.client.DexVoice.phonemes(OkHttpClient(), session, "Something else entirely.").sentences.single().utterances).isEmpty()
        assertThat(dev.trydex.core.client.DexVoice.phonemes(OkHttpClient(), session, "Hey you. What are we making today?").sentences.single().utterances).isNotEmpty()
        // Typed messages aren't spoken.
        api.sendMessage("chat-muse", "typed")
        assertThat(fake.spoken).hasSize(1)

        // The model: a 404 without one, else its bytes.
        val dir = java.nio.file.Files.createTempDirectory("voice").toFile()
        assertThat((runCatching { dev.trydex.core.client.DexVoice.model(OkHttpClient(), session, dir) }.exceptionOrNull() as dev.trydex.core.client.VoiceException).status).isEqualTo(404)
        fake.voiceModel = java.io.File(dir.parentFile, "fake-model-${System.nanoTime()}.onnx").apply { writeBytes(ByteArray(1_000) { it.toByte() }); deleteOnExit() }
        assertThat(dev.trydex.core.client.DexVoice.model(OkHttpClient(), session, dir).length()).isEqualTo(1_000)
        connection.stop()
    }

    private fun reduce(state: TranscriptState, message: ServerMessage) = when (message) {
        is ServerMessage.Snapshot -> TranscriptReducer.fromSnapshot(message.snapshot, state)
        is ServerMessage.Events -> TranscriptReducer.applyAll(state, message.events)
        else -> state
    }
}
