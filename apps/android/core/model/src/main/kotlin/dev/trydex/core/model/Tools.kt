package dev.trydex.core.model

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull

/** How the activity row and tool cards describe tool calls (apps/web/src/client/components/tool-card.tsx). */
object Tools {
    private val activities = mapOf(
        "bash" to "Running a command",
        "read_file" to "Reading a file",
        "write_file" to "Writing a file",
        "edit_file" to "Editing a file",
        "web_search" to "Searching the web",
        "web_fetch" to "Reading a page",
        "schedule_prompt" to "Scheduling a prompt",
        "list_scheduled_prompts" to "Checking the schedule",
        "cancel_scheduled_prompt" to "Cancelling a scheduled prompt",
        "vm_exec" to "Running on the VM",
        "vm_read_file" to "Reading a file on the VM",
        "vm_write_file" to "Writing a file on the VM",
        "vm_expose_port" to "Opening a port",
        "vm_screenshot" to "Looking at the VM's screen",
        "vm_browser" to "Browsing on the VM",
        "vm_stop" to "Stopping the VM",
        "vm_start" to "Starting VMs",
        "vm_agents" to "Starting helpers on the VMs",
        "vm_agent_send" to "Messaging a VM helper",
        "vm_agent_stop" to "Stopping VM helpers",
        "share_media" to "Sharing a file from the VM",
        "app_operations" to "Looking up app operations",
        "app_call" to "Managing Dex",
        "tool_search" to "Loading tools",
        "batch_tools" to "Running tools in parallel",
        "codemode" to "Running a script",
    )

    /** "Running a command", "Using github" (MCP tools are `<prefix>__<tool>`), "Reading a skill". */
    fun activity(name: String): String = when {
        "skill" in name -> "Reading a skill"
        "__" in name -> "Using ${name.substringBefore("__")}"
        else -> activities[name] ?: "Using $name"
    }

    private val summaryKeys = listOf("command", "path", "uri", "query", "url", "prompt", "name", "id", "operation")

    /** The argument worth showing beside a tool's name: its command, path, query, script line, … (first line), else its JSON. */
    fun summarize(arguments: JsonElement?): String {
        val args = arguments as? JsonObject ?: return ""
        for (key in summaryKeys) {
            val value = args[key].str
            if (!value.isNullOrEmpty()) return value.lineSequence().first()
        }
        val code = args["code"].str
        if (!code.isNullOrEmpty()) {
            val first = code.split("\n")
                .map { it.trim() }
                .firstOrNull { it.isNotEmpty() && !it.startsWith("// @options:") }
            return (first ?: code.trim()).take(120)
        }
        return args.toString().take(120)
    }

    /** Which icon a tool gets (the app maps these keys to Material symbols). */
    enum class Icon { Terminal, FileText, FilePen, Search, Globe, Clock, Monitor, Camera, Book, Plug, Layers, Code, Wrench }

    private val icons = mapOf(
        "bash" to Icon.Terminal,
        "read_file" to Icon.FileText,
        "write_file" to Icon.FilePen,
        "edit_file" to Icon.FilePen,
        "web_search" to Icon.Search,
        "web_fetch" to Icon.Globe,
        "schedule_prompt" to Icon.Clock,
        "list_scheduled_prompts" to Icon.Clock,
        "cancel_scheduled_prompt" to Icon.Clock,
        "vm_exec" to Icon.Monitor,
        "vm_read_file" to Icon.FileText,
        "vm_write_file" to Icon.FilePen,
        "vm_expose_port" to Icon.Globe,
        "vm_screenshot" to Icon.Camera,
        "vm_browser" to Icon.Globe,
        "vm_stop" to Icon.Monitor,
        "vm_start" to Icon.Monitor,
        "vm_agents" to Icon.Monitor,
        "vm_agent_send" to Icon.Monitor,
        "vm_agent_stop" to Icon.Monitor,
        "tool_search" to Icon.Search,
        "batch_tools" to Icon.Layers,
        "codemode" to Icon.Code,
    )

    fun icon(name: String): Icon = when {
        "skill" in name -> Icon.Book
        else -> icons[name] ?: if ("__" in name) Icon.Plug else Icon.Wrench
    }

    /** One nested tool call recorded by a `codemode` script in `details.calls`. */
    data class NestedCall(
        val id: Int,
        val name: String,
        val args: String = "",
        val status: String = "ok",
        val durationMs: Long? = null,
        val error: String? = null,
    )

    /** Nested tool calls recorded by a `codemode` script in `details.calls`. */
    fun nestedCalls(details: JsonElement?): List<NestedCall> {
        val items = details.obj?.get("calls").arr ?: return emptyList()
        return items.mapIndexedNotNull { index, element ->
            val obj = element.obj ?: return@mapIndexedNotNull null
            val name = obj["name"].str?.takeIf { it.isNotEmpty() } ?: return@mapIndexedNotNull null
            NestedCall(
                id = obj["id"].long?.toInt() ?: index,
                name = name,
                args = obj["args"].str.orEmpty(),
                status = obj["status"].str ?: "ok",
                durationMs = obj["durationMs"].long,
                error = obj["error"].str?.takeIf { it.isNotEmpty() },
            )
        }
    }

    const val RENDER_UI = "render_ui"

    /** A render_ui call with its program: shown as a card, not folded into the activity row. */
    fun isUi(block: ContentBlock): Boolean = block is ToolCallBlock && block.name == RENDER_UI && block.arguments["code"].str != null

    /** Thinking and tool calls: the work behind a reply. */
    fun isWork(block: ContentBlock): Boolean =
        (block is ThinkingBlock && block.thinking.isNotBlank()) || (block is ToolCallBlock && !isUi(block))

    private val memoryFile = Regex("(^|/)MEMORY\\.md$", RegexOption.IGNORE_CASE)
    private val memoryWrite = Regex("(>|\\btee\\b|sed\\s+-i)")
    private val memoryMention = Regex("MEMORY\\.md", RegexOption.IGNORE_CASE)
    private val markdownNoise = Regex("[*_`#>]+")
    private val whitespaceRun = Regex("\\s+")

    /** Memory feeds every future chat, so a change to it is always shown in the reply. */
    fun touchesMemory(block: ContentBlock): Boolean {
        if (block !is ToolCallBlock) return false
        val args = block.arguments
        return when (block.name) {
            "write_file", "edit_file" -> memoryFile.containsMatchIn(args["path"].text ?: "")
            "bash" -> {
                val command = args["command"].text ?: ""
                memoryMention.containsMatchIn(command) && memoryWrite.containsMatchIn(command)
            }
            else -> false
        }
    }

    /** The latest line of some thinking or notes, as plain text, for the activity row (scans backward in O(last line)). */
    fun latestLine(text: String): String {
        var end = text.length
        while (end > 0) {
            val nl = text.lastIndexOf('\n', end - 1)
            val start = nl + 1
            val lineEnd = if (end > start && text[end - 1] == '\r') end - 1 else end
            if (lineEnd > start) {
                val cleaned = text.substring(start, lineEnd)
                    .replace(markdownNoise, "")
                    .replace(whitespaceRun, " ")
                    .trim()
                if (cleaned.isNotEmpty()) return cleaned.takeLast(200)
            }
            if (nl < 0) break
            end = nl
        }
        return ""
    }
}

/** The note Dex puts in front of a message about what you did in the chat's generated UI (shared/ui-notes.ts). */
object UiNotes {
    private const val HEADER = "[Done in this chat's UI since my last message]"

    data class Split(val notes: List<String>, val text: String)

    fun split(text: String): Split {
        if (!text.startsWith("$HEADER\n")) return Split(emptyList(), text)
        val end = text.indexOf("\n\n")
        val block = if (end == -1) text else text.substring(0, end)
        return Split(block.split("\n").drop(1).map { it.removePrefix("- ") }, if (end == -1) "" else text.substring(end + 2))
    }
}

/**
 * A button pressed in a chat's generated UI: what it does in words, and what it carried (form fields, the button's
 * context). The agent's transcript holds it as `[UI action] …` with JSON lines for the model; chats show this instead.
 * The same reading as apps/web/src/shared/ui-action.ts (checked by goldens).
 */
data class UiAction(val message: String, val details: List<Detail>) {
    /** One form field or piece of context; `label` may be empty. */
    data class Detail(val label: String, val value: String)

    /** For screen readers: "Pressed in the UI: Deploy it. env prod, notify Yes". */
    val spoken: String
        get() {
            val carried = details.joinToString(", ") { if (it.label.isEmpty()) it.value else "${it.label} ${it.value}" }
            return "Pressed in the UI: $message" + if (carried.isEmpty()) "" else ". $carried"
        }

    companion object {
        const val PREFIX = "[UI action] "
        const val MAX_DETAILS = 6
        private const val MAX_DETAIL_CHARS = 80
        private val secret = Regex("^\\{\\{secret:[^}]*\\}\\}$")
        private val spaces = Regex("\\s+")
        private val separators = Regex("[_-]+")

        /** The action a message is, or null for any other message. */
        fun parse(text: String): UiAction? {
            if (!text.startsWith(PREFIX)) return null
            val lines = text.substring(PREFIX.length).split("\n").toMutableList()
            fun jsonLine(prefix: String): JsonElement? {
                val line = lines.last().takeIf { lines.size > 1 && it.startsWith(prefix) } ?: return null
                val value = runCatching { Json.parseToJsonElement(line.substring(prefix.length)) }.getOrNull()?.takeIf(::isJson) ?: return null
                lines.removeAt(lines.lastIndex)
                return value
            }
            val context = jsonLine("Context: ")
            val values = jsonLine("Form values: ")
            val details = mutableListOf<Detail>()
            values?.let { collect(it, "", details) }
            context?.takeIf(::isReadable)?.let { collect(it, "", details) }
            return UiAction(lines.joinToString("\n").trim(), details.take(MAX_DETAILS))
        }

        /** A message as plain words for lists: a UI action's words, anything else as it is. */
        fun strip(text: String): String = parse(text)?.message ?: text

        /** The parser also takes a bare word (`Context: soon`) as a value; JSON has none. */
        private fun isJson(node: JsonElement) = node !is JsonPrimitive || node is JsonNull || node.isString || node.booleanOrNull != null || node.doubleOrNull != null

        /** A context worth showing: a plain value or a flat set of them. Anything nested is the UI's own bookkeeping. */
        private fun isReadable(context: JsonElement): Boolean {
            fun isPlain(value: JsonElement) = value is JsonPrimitive && (!value.isString || ('{' !in value.content && '[' !in value.content))
            return isPlain(context) || (context is JsonObject && context.values.all(::isPlain))
        }

        /** A value as you'd read it: a stored secret's placeholder as dots, long text cut short. Null unless it's a single value. */
        private fun shown(node: JsonElement): String? {
            if (node !is JsonPrimitive || node is JsonNull) return null
            if (!node.isString) return node.booleanOrNull?.let { if (it) "Yes" else "No" } ?: node.content
            if (secret.matches(node.content)) return "••••••"
            val text = node.content.replace(spaces, " ").trim()
            return if (text.length > MAX_DETAIL_CHARS) text.take(MAX_DETAIL_CHARS - 1) + "…" else text
        }

        /** The values in a form's state or a context, by field name: `{ value }` wrappers opened, nesting flattened. */
        private fun collect(node: JsonElement, name: String, into: MutableList<Detail>) {
            fun add(value: String) {
                val detail = Detail(name.removePrefix("$").replace(separators, " ").trim(), value)
                if (value.isNotEmpty() && detail !in into) into += detail
            }
            when (node) {
                is JsonNull -> Unit
                is JsonPrimitive -> add(shown(node).orEmpty())
                is JsonArray -> {
                    val leaves = node.mapNotNull(::shown)
                    if (leaves.size == node.size) add(leaves.filter { it.isNotEmpty() }.joinToString(", "))
                    else node.forEach { collect(it, name, into) }
                }
                is JsonObject -> node["value"]?.let { collect(it, name, into) } ?: node.forEach { (key, value) -> collect(value, key, into) }
            }
        }
    }
}

/**
 * A prompt that ran on a schedule: the agent writes it into the transcript as a user message starting with
 * "[Scheduled task] " (runScheduledPrompt in apps/web/src/agent/dex-agent.ts). It's the chat reaching out on its own,
 * not something you said, so chats show it as a small note instead of your bubble.
 */
object ScheduledNote {
    const val PREFIX = "[Scheduled task] "

    /** The scheduled prompt's text, or null for an ordinary message. */
    fun of(text: String?): String? = text?.takeIf { it.startsWith(PREFIX) }?.substring(PREFIX.length)?.trim()
}

object Skills {
    val NAME =Regex("^[a-z0-9][a-z0-9-]{0,63}$")
    private val INVOKED = Regex("^/([a-z0-9][a-z0-9-]{0,63})(?=\\s|$)")
    /** The composer's slash lookup: the whole text is `/` and name characters. */
    private val SLASH = Regex("^/([a-z0-9-]*)$", RegexOption.IGNORE_CASE)

    /** A message that starts with `/<name>` asks for that skill. */
    fun invoked(text: String): String? = INVOKED.find(text.trimStart())?.groupValues?.get(1)

    fun slashQuery(text: String): String? = SLASH.find(text)?.groupValues?.get(1)

    fun slug(value: String): String =
        value.lowercase().replace(Regex("[^a-z0-9]+"), "-").replace(Regex("^-+|-+$"), "").take(64)

    /** Installed skills for a slash query: names containing it, prefix matches first, then alphabetical; at most 6. */
    fun matching(skills: List<SkillInfo>, query: String): List<SkillInfo> {
        val q = query.lowercase()
        return skills.filter { q in it.id }
            .sortedWith(compareByDescending<SkillInfo> { it.id.startsWith(q) }.thenBy { it.id })
            .take(6)
    }

    val SUGGESTIONS = listOf("pdf", "frontend design", "code review", "testing", "docs", "seo")
}
