package dev.trydex.core.client

import dev.trydex.core.client.AgentConnection.Companion.LONG_TIMEOUT_MS
import dev.trydex.core.client.AgentConnection.Companion.VM_TIMEOUT_MS
import dev.trydex.core.client.AgentConnection.Companion.args
import dev.trydex.core.model.AgentProfile
import dev.trydex.core.model.CharacterProfile
import dev.trydex.core.model.ChatArtifact
import dev.trydex.core.model.ChatGPTSignInStart
import dev.trydex.core.model.CommandResult
import dev.trydex.core.model.ConnectResult
import dev.trydex.core.model.CreatedAccessToken
import dev.trydex.core.model.CustomVoiceData
import dev.trydex.core.model.CustomVoiceDraft
import dev.trydex.core.model.CustomVoiceSummary
import dev.trydex.core.model.DexJson
import dev.trydex.core.model.DirectorySkill
import dev.trydex.core.model.GitHubAccess
import dev.trydex.core.model.GitHubRepo
import dev.trydex.core.model.McpCheckReport
import dev.trydex.core.model.McpConnectResult
import dev.trydex.core.model.ModelCatalog
import dev.trydex.core.model.ModelRefresh
import dev.trydex.core.model.ProjectImageCandidate
import dev.trydex.core.model.ProjectProfile
import dev.trydex.core.model.ChatAttachment
import dev.trydex.core.model.QueuedMessage
import dev.trydex.core.model.RegistryServer
import dev.trydex.core.model.SavedArtifact
import dev.trydex.core.model.ScheduledPrompt
import dev.trydex.core.model.SessionMeta
import dev.trydex.core.model.SidekickLook
import dev.trydex.core.model.SidekickLooks
import dev.trydex.core.model.SkillDetail
import dev.trydex.core.model.SpaceProfile
import dev.trydex.core.model.SkillPreview
import dev.trydex.core.model.ThinkingLevel
import dev.trydex.core.model.TranscriptImage
import dev.trydex.core.model.UiOperationResult
import dev.trydex.core.model.UsageGlance
import dev.trydex.core.model.UsageReport
import dev.trydex.core.model.VmActivity
import dev.trydex.core.model.VmChanges
import dev.trydex.core.model.VmDirectory
import dev.trydex.core.model.VmFile
import dev.trydex.core.model.VmFiles
import dev.trydex.core.model.VmInfo
import dev.trydex.core.model.VmRunResult
import dev.trydex.core.model.WorkspaceFile
import dev.trydex.core.model.WorkspaceFileContent
import dev.trydex.core.model.str
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** What the app calls on the agent (an RPC transport, so tests can stand in a fake). */
fun interface AgentRpc {
    suspend fun call(method: String, args: List<JsonElement>, timeoutMs: Long): JsonElement?
}

fun AgentConnection.asRpc() = AgentRpc { method, args, timeout -> call(method, args, timeout) }

@Serializable
data class QueueSnapshot(val items: List<QueuedMessage> = emptyList(), val held: Boolean = false)

/** Every `@callable()` on DexAgent the app uses, typed (apps/web/src/agent/dex-agent.ts). */
class DexApi(private val rpc: AgentRpc) {
    private suspend fun raw(method: String, vararg values: Any?, timeout: Long = AgentConnection.DEFAULT_TIMEOUT_MS): JsonElement? =
        rpc.call(method, args(*values), timeout)

    private suspend fun <T> typed(serializer: KSerializer<T>, method: String, vararg values: Any?, timeout: Long = AgentConnection.DEFAULT_TIMEOUT_MS): T =
        DexJson.decodeFromJsonElement(serializer, raw(method, *values, timeout = timeout) ?: JsonNull)

    private suspend fun <T> nullable(serializer: KSerializer<T>, method: String, vararg values: Any?): T? {
        val result = raw(method, *values)
        return if (result == null || result is JsonNull) null else DexJson.decodeFromJsonElement(serializer, result)
    }

    // ── Chats ────────────────────────────────────────────────────────────────

    suspend fun createSession(
        model: String?, thinking: ThinkingLevel?, agentId: String?, mcpServers: List<String>?, projectId: String?, title: String? = null,
    ): SessionMeta = typed(SessionMeta.serializer(), "createSession", buildJsonObject {
        model?.let { put("model", it) }
        thinking?.let { put("thinking", it.id) }
        title?.let { put("title", it) }
        put("agentId", agentId)
        mcpServers?.let { ids -> putJsonArray("mcpServers") { ids.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } } }
        put("projectId", projectId)
    })

    /**
     * `attachments` as `/api/attachments` returned them (DexUploads); left out when there are none, as the web does.
     * [spoken]: said on a voice call, so the reply is written to be read aloud (an agent from before calls ignores it).
     */
    suspend fun sendMessage(sessionId: String, text: String, attachments: List<ChatAttachment> = emptyList(), spoken: Boolean = false) {
        val files = attachments.takeIf { it.isNotEmpty() }?.let { list -> kotlinx.serialization.json.JsonArray(list.map { it.json }) }
        when {
            spoken -> raw("sendMessage", sessionId, text, files, buildJsonObject { put("spoken", true) })
            files == null -> raw("sendMessage", sessionId, text)
            else -> raw("sendMessage", sessionId, text, files)
        }
    }
    suspend fun renameSession(sessionId: String, title: String) { raw("renameSession", sessionId, title) }
    suspend fun regenerateSessionTitle(sessionId: String): String = typed(String.serializer(), "regenerateSessionTitle", sessionId, timeout = 60_000)
    suspend fun deleteSession(sessionId: String) { raw("deleteSession", sessionId) }
    suspend fun abort(sessionId: String) { raw("abort", sessionId) }
    suspend fun continueSession(sessionId: String) { raw("continueSession", sessionId) }
    suspend fun setSessionMuted(sessionId: String, muted: Boolean) { raw("setSessionMuted", sessionId, muted) }

    /** You've seen this chat's latest (presence does it too; this is the backup when a chat opens). */
    suspend fun markSessionRead(sessionId: String) { raw("markSessionRead", sessionId) }
    /** Brings a chat back as unread, to come back to later. */
    suspend fun markSessionUnread(sessionId: String) { raw("markSessionUnread", sessionId) }

    /** Settle (or move back to the inbox) and snooze; a null `snoozedUntil` unsnoozes. */
    suspend fun settle(sessionId: String, settled: Boolean) {
        raw("triageSession", sessionId, buildJsonObject { put("settled", settled) })
    }

    suspend fun snooze(sessionId: String, until: Long?) {
        raw("triageSession", sessionId, buildJsonObject { put("snoozedUntil", until) })
    }

    suspend fun configureSession(sessionId: String, model: String? = null, thinking: ThinkingLevel? = null, mcpServers: List<String>? = null) {
        raw("configureSession", sessionId, buildJsonObject {
            model?.let { put("model", it) }
            thinking?.let { put("thinking", it.id) }
            mcpServers?.let { ids -> putJsonArray("mcpServers") { ids.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } } }
        })
    }

    suspend fun listQueue(sessionId: String): QueueSnapshot = typed(QueueSnapshot.serializer(), "listQueue", sessionId)
    suspend fun editQueued(sessionId: String, id: String, text: String) { raw("editQueued", sessionId, id, text) }
    suspend fun removeQueued(sessionId: String, id: String) { raw("removeQueued", sessionId, id) }
    suspend fun moveQueued(sessionId: String, id: String, index: Int) { raw("moveQueued", sessionId, id, index) }
    suspend fun steerQueued(sessionId: String, id: String) { raw("steerQueued", sessionId, id) }

    suspend fun transcriptImage(sessionId: String, ref: String): TranscriptImage? = nullable(TranscriptImage.serializer(), "transcriptImage", sessionId, ref)
    suspend fun storeChatSecret(sessionId: String, field: String, value: String): String = typed(String.serializer(), "storeChatSecret", sessionId, field, value)
    suspend fun listArtifacts(sessionId: String): List<ChatArtifact> = typed(ListSerializer(ChatArtifact.serializer()), "listArtifacts", sessionId)
    suspend fun saveArtifact(sessionId: String, url: String): SavedArtifact = typed(SavedArtifact.serializer(), "saveArtifact", sessionId, url, timeout = LONG_TIMEOUT_MS)

    // ── Generated UI ─────────────────────────────────────────────────────────

    suspend fun runUiOperation(sessionId: String, name: String, arguments: JsonElement, query: Boolean, confirmed: Boolean = false): UiOperationResult =
        UiOperationResult.parse(raw("runUiOperation", sessionId, name, arguments, buildJsonObject {
            put("query", query)
            if (confirmed) put("confirmed", true)
        }, timeout = LONG_TIMEOUT_MS))

    suspend fun uiStates(sessionId: String): Map<String, JsonElement> =
        (raw("uiStates", sessionId) as? JsonObject)?.toMap() ?: emptyMap()

    suspend fun saveUiState(sessionId: String, card: String, state: JsonElement) { raw("saveUiState", sessionId, card, state) }

    // ── Models and settings ──────────────────────────────────────────────────

    suspend fun modelCatalog(): ModelCatalog = typed(ModelCatalog.serializer(), "modelCatalog")
    suspend fun refreshModelList(): ModelRefresh = typed(ModelRefresh.serializer(), "refreshModelList", timeout = 60_000)

    suspend fun updateSettings(patch: JsonObject) { raw("updateSettings", patch) }

    suspend fun connectCline(key: String): ConnectResult = typed(ConnectResult.serializer(), "connectCline", key)
    suspend fun disconnectCline() { raw("disconnectCline") }
    suspend fun connectOpenCode(key: String): ConnectResult = typed(ConnectResult.serializer(), "connectOpenCode", key)
    suspend fun disconnectOpenCode() { raw("disconnectOpenCode") }
    suspend fun startChatGPTSignIn(): ChatGPTSignInStart = typed(ChatGPTSignInStart.serializer(), "startChatGPTSignIn")
    suspend fun finishChatGPTSignIn(callbackUrl: String): ConnectResult = typed(ConnectResult.serializer(), "finishChatGPTSignIn", callbackUrl)
    suspend fun disconnectChatGPT() { raw("disconnectChatGPT") }
    /** Both refresh the model list before answering (connecting also checks which models the key's plan covers): a list refresh's time. */
    suspend fun connectCommandCode(key: String): ConnectResult = typed(ConnectResult.serializer(), "connectCommandCode", key, timeout = 60_000)
    suspend fun disconnectCommandCode() { raw("disconnectCommandCode", timeout = 60_000) }
    /** OpenRouter's free models are listed with or without a key, so neither waits for the model list. */
    suspend fun connectOpenRouter(key: String): ConnectResult = typed(ConnectResult.serializer(), "connectOpenRouter", key)
    suspend fun disconnectOpenRouter() { raw("disconnectOpenRouter") }
    suspend fun connectBoat(key: String): ConnectResult = typed(ConnectResult.serializer(), "connectBoat", key)
    suspend fun disconnectBoat(): ConnectResult = typed(ConnectResult.serializer(), "disconnectBoat")
    suspend fun connectGitHub(token: String): ConnectResult = typed(ConnectResult.serializer(), "connectGitHub", token, "token")
    suspend fun disconnectGitHub() { raw("disconnectGitHub") }
    suspend fun signOutEverywhere() { raw("signOutEverywhere") }

    /** Saves a secret every chat's VM gets. Pass the existing note when only replacing the value (null resets it). */
    suspend fun saveSecret(name: String, value: String?, note: String): String = typed(String.serializer(), "saveSecret", name, value, note)
    suspend fun removeSecret(name: String) { raw("removeSecret", name) }

    suspend fun listScheduledPrompts(): List<ScheduledPrompt> = typed(ListSerializer(ScheduledPrompt.serializer()), "listScheduledPrompts")
    suspend fun cancelScheduledPrompt(id: String) { raw("cancelScheduledPrompt", id) }

    // ── Workspace ────────────────────────────────────────────────────────────

    suspend fun listFiles(): List<WorkspaceFile> = typed(ListSerializer(WorkspaceFile.serializer()), "listFiles")
    suspend fun readFile(path: String): WorkspaceFileContent = typed(WorkspaceFileContent.serializer(), "readFile", path)
    suspend fun writeFile(path: String, content: String) { raw("writeFile", path, content) }
    suspend fun deleteFile(path: String) { raw("deleteFile", path) }
    suspend fun runCommand(command: String): CommandResult = typed(CommandResult.serializer(), "runCommand", command, timeout = 120_000)

    // ── Agents and projects ──────────────────────────────────────────────────

    suspend fun saveAgent(draft: JsonObject): AgentProfile = typed(AgentProfile.serializer(), "saveAgent", draft)
    suspend fun deleteAgent(id: String) { raw("deleteAgent", id) }
    suspend fun saveProject(draft: JsonObject): ProjectProfile = typed(ProjectProfile.serializer(), "saveProject", draft)
    suspend fun deleteProject(id: String) { raw("deleteProject", id) }
    suspend fun projectImageCandidates(repo: String): List<ProjectImageCandidate> =
        typed(ListSerializer(ProjectImageCandidate.serializer()), "projectImageCandidates", repo, timeout = 60_000)
    suspend fun searchGitHubRepos(query: String, owner: String?): List<GitHubRepo> =
        if (owner == null) typed(ListSerializer(GitHubRepo.serializer()), "searchGitHubRepos", query, timeout = 60_000)
        else typed(ListSerializer(GitHubRepo.serializer()), "searchGitHubRepos", query, owner, timeout = 60_000)
    suspend fun listGitHubBranches(fullName: String): List<String> = typed(ListSerializer(String.serializer()), "listGitHubBranches", fullName)
    suspend fun githubRepoAccess(): GitHubAccess = typed(GitHubAccess.serializer(), "githubRepoAccess")

    // ── Characters ───────────────────────────────────────────────────────────

    /** Creates (no id) or updates a character; creating also starts their conversation. */
    suspend fun saveCharacter(draft: JsonObject): CharacterProfile = typed(CharacterProfile.serializer(), "saveCharacter", draft, timeout = 60_000)
    /** Their conversations stay, as ordinary chats. */
    suspend fun deleteCharacter(id: String) { raw("deleteCharacter", id, timeout = 60_000) }
    /** Start over: a new conversation (same memory); the profile comes back with its new `sessionId`. */
    suspend fun restartCharacter(id: String): CharacterProfile = typed(CharacterProfile.serializer(), "restartCharacter", id, timeout = 60_000)
    suspend fun characterMemory(id: String): String = typed(String.serializer(), "characterMemory", id)
    /** Replaces their memory; empty clears it. */
    suspend fun saveCharacterMemory(id: String, text: String) { raw("saveCharacterMemory", id, text) }

    /** Sends a message to another sidekick by id, name, or sessionId, optionally relaying their reply back. */
    suspend fun messageSidekick(target: String, message: String, waitForReply: Boolean = false, fromSessionId: String? = null): JsonElement? =
        raw("messageSidekick", target, message, buildJsonObject {
            put("waitForReply", waitForReply)
            fromSessionId?.let { put("fromSessionId", it) }
        })

    // ── Voices (custom Reverb-TTS clones) ───────────────────────────────────

    suspend fun listVoices(): List<CustomVoiceSummary> = typed(ListSerializer(CustomVoiceSummary.serializer()), "listVoices")
    suspend fun getVoice(id: String): CustomVoiceData? = nullable(CustomVoiceData.serializer(), "getVoice", id)
    suspend fun saveVoice(draft: CustomVoiceDraft): CustomVoiceSummary =
        typed(CustomVoiceSummary.serializer(), "saveVoice", DexJson.encodeToJsonElement(CustomVoiceDraft.serializer(), draft))
    suspend fun deleteVoice(id: String) { raw("deleteVoice", id) }

    // ── Spaces ───────────────────────────────────────────────────────────────

    /** Creates (no id) or updates a space; creating opens its coordinator's chat (`sessionId`). */
    suspend fun saveSpace(draft: JsonObject): SpaceProfile = typed(SpaceProfile.serializer(), "saveSpace", draft, timeout = 60_000)
    /** Deletes the space, its coordinator's chat, and all its threads with their VMs. */
    suspend fun deleteSpace(id: String) { raw("deleteSpace", id, timeout = 60_000) }
    /** The coordinator's notes (Markdown; may be empty). */
    suspend fun spaceNotes(id: String): String = raw("spaceNotes", id)?.str ?: ""

    // ── MCP ──────────────────────────────────────────────────────────────────

    suspend fun saveMcpServer(draft: JsonObject): McpConnectResult = typed(McpConnectResult.serializer(), "saveMcpServer", draft, timeout = LONG_TIMEOUT_MS)
    suspend fun connectMcpServer(id: String): McpConnectResult = typed(McpConnectResult.serializer(), "connectMcpServer", id, timeout = LONG_TIMEOUT_MS)
    suspend fun setMcpServerDefault(id: String, on: Boolean) { raw("setMcpServerDefault", id, on) }
    suspend fun deleteMcpServer(id: String) { raw("deleteMcpServer", id) }
    suspend fun searchMcpRegistry(query: String, source: String): List<RegistryServer> =
        typed(ListSerializer(RegistryServer.serializer()), "searchMcpRegistry", query, source, timeout = 60_000)
    suspend fun checkMcpServer(server: RegistryServer): McpCheckReport =
        typed(McpCheckReport.serializer(), "checkMcpServer", DexJson.encodeToJsonElement(RegistryServer.serializer(), server), timeout = 90_000)

    // ── Skills ───────────────────────────────────────────────────────────────

    suspend fun searchSkills(query: String): List<DirectorySkill> = typed(ListSerializer(DirectorySkill.serializer()), "searchSkills", query)
    suspend fun previewSkill(source: String, skillId: String): SkillPreview = typed(SkillPreview.serializer(), "previewSkill", source, skillId, timeout = 60_000)
    suspend fun installSkill(source: String, skillId: String, auto: Boolean = true): SkillDetail =
        typed(SkillDetail.serializer(), "installSkill", source, skillId, auto, timeout = 90_000)
    suspend fun getSkill(id: String): SkillDetail? = nullable(SkillDetail.serializer(), "getSkill", id)
    suspend fun saveSkill(id: String?, name: String, description: String, instructions: String, auto: Boolean): SkillDetail =
        typed(SkillDetail.serializer(), "saveSkill", buildJsonObject {
            id?.let { put("id", it) }
            put("name", name)
            put("description", description)
            put("instructions", instructions)
            put("auto", auto)
        })
    suspend fun setSkillAuto(id: String, auto: Boolean) { raw("setSkillAuto", id, auto) }
    suspend fun updateSkill(id: String): SkillDetail = typed(SkillDetail.serializer(), "updateSkill", id, timeout = 90_000)
    suspend fun removeSkill(id: String) { raw("removeSkill", id) }

    // ── VMs ──────────────────────────────────────────────────────────────────

    suspend fun vmRefresh(key: String): VmInfo = typed(VmInfo.serializer(), "vmRefresh", key)
    suspend fun vmStart(key: String): VmInfo = typed(VmInfo.serializer(), "vmStart", key, timeout = VM_TIMEOUT_MS)
    suspend fun vmStop(key: String): VmInfo = typed(VmInfo.serializer(), "vmStop", key, timeout = LONG_TIMEOUT_MS)
    suspend fun vmDestroy(key: String): VmInfo = typed(VmInfo.serializer(), "vmDestroy", key, timeout = LONG_TIMEOUT_MS)
    suspend fun vmRerunSetup(key: String) { raw("vmRerunSetup", key, timeout = VM_TIMEOUT_MS) }
    suspend fun vmTouch(key: String) { raw("vmTouch", key) }
    suspend fun vmActivity(key: String, limit: Int = 150): List<VmActivity> = typed(ListSerializer(VmActivity.serializer()), "vmActivity", key, limit)
    suspend fun vmRun(key: String, command: String): VmRunResult = typed(VmRunResult.serializer(), "vmRun", key, command, timeout = VM_TIMEOUT_MS)
    suspend fun vmDesktopUrl(key: String, mode: String): String? =
        raw("vmDesktopUrl", key, mode, timeout = 300_000)?.str
    suspend fun vmExposePort(key: String, port: Int, public: Boolean): String = typed(String.serializer(), "vmExposePort", key, port, public, timeout = VM_TIMEOUT_MS)

    // A running VM's files (`vmFiles`): each is null when the VM isn't running, since looking never starts or wakes
    // it. Agents from before the Files panel don't have the callable (the call throws).

    /** A folder, up to 500 entries from [offset] (pass `next` for more). */
    suspend fun vmDirectory(key: String, path: String = VmFiles.HOME, offset: Int = 0): VmDirectory? =
        vmFiles(VmDirectory.serializer(), key, "directory", path, offset)

    /** Staged, unstaged, and untracked Git changes in the repository at [path], or in the repositories just inside it. */
    suspend fun vmChanges(key: String, path: String = VmFiles.HOME): VmChanges? = vmFiles(VmChanges.serializer(), key, "changes", path, 0)

    /** A file's text (the first 64 KB) and its version in Git HEAD. */
    suspend fun vmFile(key: String, path: String): VmFile? = vmFiles(VmFile.serializer(), key, "file", path, 0)

    private suspend fun <T> vmFiles(serializer: KSerializer<T>, key: String, view: String, path: String, offset: Int): T? {
        val result = raw("vmFiles", key, view, path, offset, timeout = 60_000) as? JsonObject ?: return null
        if (result["running"]?.let { it as? JsonPrimitive }?.content != "true") return null
        return DexJson.decodeFromJsonElement(serializer, result["data"] ?: JsonNull)
    }

    // ── Usage, notifications, access ─────────────────────────────────────────

    suspend fun usageReport(range: String): UsageReport = typed(UsageReport.serializer(), "usageReport", range, timeout = 60_000)

    /** The allowances, most used first, and today's tokens (the agent keeps it 30 seconds). Agents from before the meter don't have it (the call throws). */
    suspend fun usageGlance(): UsageGlance = typed(UsageGlance.serializer(), "usageGlance")

    suspend fun pushUpdate(id: String, kinds: List<String>? = null, onlyWhenAway: Boolean? = null) {
        raw("pushUpdate", id, buildJsonObject {
            kinds?.let { list -> putJsonArray("kinds") { list.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } } }
            onlyWhenAway?.let { put("onlyWhenAway", it) }
        })
    }
    suspend fun pushUnsubscribe(id: String) { raw("pushUnsubscribe", id) }

    /**
     * This app's push token (Firebase on Android); returns its device id. It upserts by token, so call it on every
     * start and whenever the token changes. [environment] is APNs' (sandbox or production); null for Android.
     */
    suspend fun registerNativePush(platform: String, token: String, environment: String?, label: String): String =
        typed(String.serializer(), "registerNativePush", platform, token, environment, label)
    suspend fun pushTest(id: String): String? = raw("pushTest", id)?.str

    suspend fun createAccessToken(label: String, scope: String, days: Int?): CreatedAccessToken =
        typed(CreatedAccessToken.serializer(), "createAccessToken", label, scope, days)
    suspend fun revokeAccessToken(id: String) { raw("revokeAccessToken", id) }
    suspend fun resolvePendingAction(id: String, approve: Boolean) { raw("resolvePendingAction", id, approve) }

    companion object {
        /** A draft's JSON (the agent validates and normalizes it). */
        fun <T> draft(serializer: KSerializer<T>, value: T): JsonObject = DexJson.encodeToJsonElement(serializer, value) as JsonObject

        /**
         * A project as `saveProject` takes it: no id when new (blank), no timestamps, and explicit nulls, since a left-out
         * `image` keeps the saved picture and null clears it.
         */
        fun projectDraft(project: ProjectProfile): JsonObject {
            val json = draft(ProjectProfile.serializer(), project).toMutableMap()
            json.remove("createdAt")
            json.remove("updatedAt")
            if (project.id.isEmpty()) json.remove("id")
            json["image"] = project.image?.let(::JsonPrimitive) ?: JsonNull
            json["vmSize"] = project.vmSize?.let(::JsonPrimitive) ?: JsonNull
            return JsonObject(json)
        }

        /**
         * A sidekick as `saveCharacter` takes it (a CharacterDraft): no id when new (blank), no conversation or
         * timestamps. Its picture and look go only when [picture] says they changed, then explicitly (null removes);
         * left out, the agent keeps them.
         */
        fun characterDraft(character: CharacterProfile, picture: Boolean): JsonObject {
            val json = draft(CharacterProfile.serializer(), character).toMutableMap()
            json.remove("sessionId")
            json.remove("createdAt")
            json.remove("updatedAt")
            if (character.id.isEmpty()) json.remove("id")
            // Always stated: left out, the agent keeps the voice it has, and null goes back to the one from their id.
            json["voice"] = character.voice?.let(::JsonPrimitive) ?: JsonNull
            if (picture) {
                json["image"] = character.image?.let(::JsonPrimitive) ?: JsonNull
                // With its finish and material always stated: older apps show the picture of a look with finish, and
                // stating material ensures switching back to flat isn't mistaken for an older app omitting it.
                json["look"] = character.look?.let { look ->
                    JsonObject(
                        DexJson.encodeToJsonElement(SidekickLook.serializer(), look).jsonObject +
                            ("material" to JsonPrimitive(SidekickLooks.cleanMaterial(look.material))) +
                            ("finish" to (look.finish?.let(::JsonPrimitive) ?: JsonNull)),
                    )
                } ?: JsonNull
            } else {
                json.remove("image")
                json.remove("look")
            }
            return JsonObject(json)
        }

        /** A sidekick with a new notification setting, keeping their picture and look as they are. */
        fun characterNotifyDraft(character: CharacterProfile, notify: dev.trydex.core.model.SidekickNotify): JsonObject =
            characterDraft(character.copy(notify = notify.id), picture = false)

        /** A space as `saveSpace` takes it (a SpaceDraft): no id when new, and an explicit null for no project. */
        fun spaceDraft(id: String?, name: String, goal: String, projectId: String?): JsonObject = buildJsonObject {
            if (!id.isNullOrEmpty()) put("id", id)
            put("name", name.trim())
            put("goal", goal.trim())
            put("projectId", projectId?.let(::JsonPrimitive) ?: JsonNull)
        }

        /** An agent as `saveAgent` takes it: no id when new (blank), no timestamps, and explicit voice (null clears). */
        fun agentDraft(agent: AgentProfile): JsonObject {
            val json = draft(AgentProfile.serializer(), agent).toMutableMap()
            json.remove("createdAt")
            json.remove("updatedAt")
            if (agent.id.isEmpty()) json.remove("id")
            json["voice"] = agent.voice?.let(::JsonPrimitive) ?: JsonNull
            return JsonObject(json)
        }
    }
}
