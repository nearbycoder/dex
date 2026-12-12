package dev.trydex.core.model

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

/** One chat as the app shows it, folded from Pi's snapshot and event batches (TranscriptState on the web). */
data class TranscriptState(
    val entries: List<EntryRecord> = emptyList(),
    /** The assistant message being streamed, if any. */
    val streaming: AssistantMessage? = null,
    val tools: Map<String, LiveTool> = emptyMap(),
    val running: Boolean = false,
    val queued: Int = 0,
    val retry: RetryInfo? = null,
    val error: String? = null,
    /** The agent has sent this chat's snapshot (or it came from the device's copy). */
    val loaded: Boolean = false,
    val artifacts: List<ChatArtifact> = emptyList(),
    val savingArtifacts: List<String> = emptyList(),
    /** Dex's queue: messages waiting for the run to end, next first; held after you stopped the chat. */
    val queue: List<QueuedMessage> = emptyList(),
    val queueHeld: Boolean = false,
) {
    /** How many user messages the agent has recorded (the pending-message bookkeeping counts these). */
    val userCount: Int get() = entries.count { it.kind == "pi.user" }

    companion object {
        val Empty = TranscriptState()
    }
}

object TranscriptReducer {
    fun fromSnapshot(snapshot: SnapshotEvent, previous: TranscriptState = TranscriptState.Empty) = TranscriptState(
        entries = snapshot.entries,
        streaming = snapshot.streaming,
        tools = snapshot.tools.associateBy { it.callId },
        running = snapshot.running,
        queued = snapshot.queued,
        retry = snapshot.retry,
        error = null,
        loaded = true,
        // Sent right after the snapshot; keep what's known until then.
        artifacts = previous.artifacts,
        savingArtifacts = previous.savingArtifacts,
        queue = previous.queue,
        queueHeld = previous.queueHeld,
    )

    private fun append(entries: List<EntryRecord>, entry: EntryRecord): List<EntryRecord> {
        // Scan backward since duplicate deliveries almost always hit the tail (O(1) common case).
        for (i in entries.lastIndex downTo 0) {
            if (entries[i].id == entry.id) return entries
        }
        return entries + entry
    }

    private fun updateTool(state: TranscriptState, callId: String, name: String, update: (LiveTool) -> LiveTool): TranscriptState {
        val current = state.tools[callId] ?: LiveTool(callId = callId, name = name, status = "running")
        return state.copy(tools = state.tools + (callId to update(current)))
    }

    fun apply(state: TranscriptState, event: AgentEvent): TranscriptState = when (event) {
        is AgentEvent.Snapshot -> fromSnapshot(event.snapshot, state)
        AgentEvent.RunStart -> state.copy(running = true, error = null)
        AgentEvent.RunEnd -> state.copy(running = false, streaming = null, tools = emptyMap(), retry = null)
        is AgentEvent.MessageStart -> (event.message as? AssistantMessage)?.let { state.copy(streaming = it) } ?: state
        is AgentEvent.MessageUpdate -> state.streaming?.let { state.copy(streaming = applyChanges(it, event.changes)) } ?: state
        is AgentEvent.MessageEnd -> state.copy(streaming = null, entries = append(state.entries, event.entry))
        is AgentEvent.EntryAppended -> state.copy(entries = append(state.entries, event.entry))
        is AgentEvent.ToolStart ->
            if (event.parent != null) state
            else updateTool(state, event.callId, event.name) { it.copy(name = event.name, status = "running", args = event.args) }
        is AgentEvent.ToolUpdate ->
            if (event.parent != null) state
            else updateTool(state, event.callId, event.name) { tool ->
                val output = when {
                    event.set != null -> event.set
                    event.trimStart != null || event.append != null ->
                        tool.output.drop((event.trimStart ?: 0).coerceAtLeast(0)) + (event.append ?: "")
                    else -> tool.output
                }
                tool.copy(output = output, details = event.details ?: tool.details)
            }
        is AgentEvent.ToolEnd ->
            if (event.parent != null) state
            else {
                val withTool = updateTool(state, event.callId, event.name) { it.copy(status = "done") }
                event.entry?.let { withTool.copy(entries = append(withTool.entries, it)) } ?: withTool
            }
        is AgentEvent.InboxUpdate -> state.copy(queued = event.count)
        is AgentEvent.AutoRetryStart -> state.copy(retry = RetryInfo(event.at, event.error))
        AgentEvent.AutoRetryEnd -> state.copy(retry = null)
        is AgentEvent.TaskFailed -> state.copy(error = event.message)
        is AgentEvent.Other -> state
    }

    fun applyAll(state: TranscriptState, events: List<AgentEvent>): TranscriptState = events.fold(state, ::apply)

    fun applyChanges(message: AssistantMessage, changes: List<MessageChange>): AssistantMessage {
        if (changes.isEmpty()) return message
        val content = message.content.toMutableList()
        fun set(index: Int, block: ContentBlock) {
            while (content.size <= index) content.add(OtherBlock())
            content[index] = block
        }
        // Coalesce consecutive TextDelta / ThinkingDelta entries with StringBuilder to avoid O(K^2) string copying per batch.
        var i = 0
        val size = changes.size
        while (i < size) {
            when (val change = changes[i]) {
                is MessageChange.Replace -> return change.message
                is MessageChange.SetBlock -> {
                    set(change.contentIndex, change.block)
                    i++
                }
                is MessageChange.TextDelta -> {
                    val idx = change.contentIndex
                    val block = content.getOrNull(idx) as? TextBlock
                    if (block != null) {
                        var j = i + 1
                        while (j < size) {
                            val next = changes[j]
                            if (next is MessageChange.TextDelta && next.contentIndex == idx) j++ else break
                        }
                        if (j == i + 1) {
                            content[idx] = block.copy(text = block.text + change.delta)
                        } else {
                            val sb = StringBuilder(block.text.length + 64).append(block.text)
                            for (k in i until j) sb.append((changes[k] as MessageChange.TextDelta).delta)
                            content[idx] = block.copy(text = sb.toString())
                        }
                        i = j
                    } else {
                        i++
                    }
                }
                is MessageChange.ThinkingDelta -> {
                    val idx = change.contentIndex
                    val block = content.getOrNull(idx) as? ThinkingBlock
                    if (block != null) {
                        var j = i + 1
                        while (j < size) {
                            val next = changes[j]
                            if (next is MessageChange.ThinkingDelta && next.contentIndex == idx) j++ else break
                        }
                        if (j == i + 1) {
                            content[idx] = block.copy(thinking = block.thinking + change.delta)
                        } else {
                            val sb = StringBuilder(block.thinking.length + 64).append(block.thinking)
                            for (k in i until j) sb.append((changes[k] as MessageChange.ThinkingDelta).delta)
                            content[idx] = block.copy(thinking = sb.toString())
                        }
                        i = j
                    } else {
                        i++
                    }
                }
                is MessageChange.ToolCallDelta -> {
                    val idx = change.contentIndex
                    val block = content.getOrNull(idx) as? ToolCallBlock
                    if (block != null) {
                        var j = i + 1
                        while (j < size) {
                            val next = changes[j]
                            if (next is MessageChange.ToolCallDelta && next.contentIndex == idx && next.path == change.path) j++ else break
                        }
                        val delta = if (j == i + 1) {
                            change.delta
                        } else {
                            val sb = StringBuilder(64)
                            for (k in i until j) sb.append((changes[k] as MessageChange.ToolCallDelta).delta)
                            sb.toString()
                        }
                        content[idx] = block.copy(arguments = appendAtPath(block.arguments, change.path, delta))
                        i = j
                    } else {
                        i++
                    }
                }
            }
        }
        return message.copy(content = content)
    }

    /** Appends `delta` to the string at `path` inside `target`, creating objects on the way (appendAtPath on the web). */
    fun appendAtPath(target: JsonObject, path: List<JsonPrimitive>, delta: String): JsonObject {
        if (path.isEmpty()) return target
        fun key(primitive: JsonPrimitive) = if (primitive.isString) primitive.content else primitive.intOrNull?.toString() ?: primitive.content
        fun go(node: JsonObject, depth: Int): JsonObject {
            val name = key(path[depth])
            val next: JsonElement = if (depth == path.lastIndex) {
                val current = node[name].str ?: ""
                JsonPrimitive(current + delta)
            } else {
                go(node[name] as? JsonObject ?: JsonObject(emptyMap()), depth + 1)
            }
            return JsonObject(node + (name to next))
        }
        return go(target, 0)
    }
}

/** Tool results by call id, across the transcript. */
fun toolResults(entries: List<EntryRecord>): Map<String, ToolResultMessage> = buildMap {
    for (entry in entries) for (message in entry.model.orEmpty()) if (message is ToolResultMessage) put(message.toolCallId, message)
}

sealed interface DisplayItem {
    val id: String

    /**
     * One of your messages: its text without attachment tags, the files those name, and its images (`data` inline when
     * small, else a `ref` to load it by).
     */
    data class User(
        override val id: String,
        val text: String,
        val images: Int,
        val files: List<AttachedFile> = emptyList(),
        val imageParts: List<ImageBlock> = emptyList(),
    ) : DisplayItem

    /** One reply: the assistant messages between two user messages, the last one possibly still streaming. */
    data class Assistant(
        override val id: String,
        val messages: List<AssistantMessage>,
        val streaming: Boolean,
        val endedAt: Long?,
    ) : DisplayItem

    /** A summary or reset: where the model's context starts again. `summary`: what the model was given instead. */
    data class Divider(override val id: String, val label: String, val summary: String? = null) : DisplayItem
}

private val summaryWrapper = Regex("<summary>\\n?([\\s\\S]*?)\\n?</summary>\\s*$")

/** What a summary or reset gave the model: the summary without Pi's wrapper, or the handoff (transcript.ts summaryText). */
private fun summaryText(entry: EntryRecord): String {
    val text = entry.model.orEmpty().filterIsInstance<UserMessage>().joinToString("\n\n") { splitAttachments(it.text).first }
    return (summaryWrapper.find(text)?.groupValues?.get(1) ?: text).trim()
}

/** Rows built from recorded entries only, so streaming tokens don't re-walk the whole chat. */
fun recordedDisplayItems(entries: List<EntryRecord>): List<DisplayItem> {
    val items = ArrayList<DisplayItem>()
    var assistantMessages: MutableList<AssistantMessage>? = null
    for (entry in entries) {
        // A summary's text (and a reset's handoff) is a user message for the model, not something you said.
        if (entry.kind == "pi.reset" || entry.kind == "pi.compaction") {
            assistantMessages = null
            val label = if (entry.kind == "pi.reset") "Context reset" else "Earlier messages summarized"
            items += DisplayItem.Divider(entry.id.toString(), label, summaryText(entry).ifEmpty { null })
            continue
        }
        entry.model.orEmpty().forEachIndexed { index, message ->
            val id = "${entry.id}:$index"
            when (message) {
                is UserMessage -> {
                    assistantMessages = null
                    val (text, files) = splitAttachments(message.text)
                    items += DisplayItem.User(id, text, message.imageCount, files, message.content.filterIsInstance<ImageBlock>())
                }
                is AssistantMessage -> {
                    val ended = message.timestamp + (message.durationMs ?: 0)
                    val last = items.lastOrNull()
                    if (last is DisplayItem.Assistant && assistantMessages != null) {
                        assistantMessages!!.add(message)
                        items[items.lastIndex] = last.copy(endedAt = ended)
                    } else {
                        val list = ArrayList<AssistantMessage>(2).apply { add(message) }
                        assistantMessages = list
                        items += DisplayItem.Assistant(id, list, streaming = false, endedAt = ended)
                    }
                }
                is ToolResultMessage -> {
                    val last = items.lastOrNull()
                    if (last is DisplayItem.Assistant) items[items.lastIndex] = last.copy(endedAt = maxOf(last.endedAt ?: 0, message.timestamp))
                }
                is OtherMessage -> Unit
            }
        }
    }
    return items
}

/** Appends the currently streaming message onto already-built [recorded] rows without rebuilding prior rows. */
fun displayItems(recorded: List<DisplayItem>, streaming: AssistantMessage?): List<DisplayItem> {
    if (streaming == null) return recorded
    val last = recorded.lastOrNull()
    return if (last is DisplayItem.Assistant) {
        ArrayList<DisplayItem>(recorded.size).apply {
            for (i in 0 until recorded.lastIndex) add(recorded[i])
            add(last.copy(messages = last.messages + streaming, streaming = true, endedAt = last.endedAt))
        }
    } else {
        ArrayList<DisplayItem>(recorded.size + 1).apply {
            addAll(recorded)
            add(DisplayItem.Assistant("streaming", listOf(streaming), streaming = true, endedAt = null))
        }
    }
}

/** The transcript as rows: user messages, replies (consecutive assistant messages), and context dividers. */
fun displayItems(state: TranscriptState): List<DisplayItem> =
    displayItems(recordedDisplayItems(state.entries), state.streaming)
