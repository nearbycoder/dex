import type { AssistantMessage, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai"
// Relative, with .ts: the Android goldens (apps/android/tools/goldens) run this file in Node, which has no ~ alias.
import { type AttachedFile, splitAttachments } from "../../shared/attachments.ts"
import type { EntryRecord } from "@earendil-works/pi-durable"
import type { ChatArtifact } from "~/shared/media"
import type { AgentEvent, QueuedMessage, SnapshotEvent } from "../../shared/protocol.ts"

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

export interface LiveTool {
  readonly callId: string
  readonly name: string
  readonly status: "pending" | "running" | "done"
  readonly args?: unknown
  readonly output: string
  readonly details?: unknown
}

/** One chat as the UI sees it, folded from Pi's snapshot and event batches. */
export interface TranscriptState {
  readonly entries: ReadonlyArray<EntryRecord>
  /** The assistant message being streamed, if any. */
  readonly streaming: AssistantMessage | null
  readonly tools: Readonly<Record<string, LiveTool>>
  readonly running: boolean
  readonly queued: number
  readonly retry: { readonly at: number; readonly error: string } | null
  readonly error: string | null
  /** The agent has sent this chat's snapshot (or it was shown from the recent-chats cache). */
  readonly loaded: boolean
  /** Files stored in the chat, and the VM links (as sources) being saved into it. */
  readonly artifacts: ReadonlyArray<ChatArtifact>
  readonly savingArtifacts: ReadonlyArray<string>
  /** Messages waiting for the chat to finish its run (Dex's queue), next first; held after you stopped the chat. */
  readonly queue: ReadonlyArray<QueuedMessage>
  readonly queueHeld: boolean
  /** The chat has older entries than `entries` holds ("Show earlier messages" loads them). */
  readonly earlier: boolean
}

export const emptyTranscript: TranscriptState = {
  entries: [],
  streaming: null,
  tools: {},
  running: false,
  queued: 0,
  retry: null,
  error: null,
  loaded: false,
  artifacts: [],
  savingArtifacts: [],
  queue: [],
  queueHeld: false,
  earlier: false
}

// Tracks entry arrays verified to have strictly ascending IDs and `[...prev, ...added]` append lineage so merges/views stay O(1).
const orderedEntries = new WeakSet<ReadonlyArray<EntryRecord>>()
const appendLineage = new WeakMap<ReadonlyArray<EntryRecord>, { readonly prev: ReadonlyArray<EntryRecord>; readonly added: ReadonlyArray<EntryRecord> }>()

const isStrictlyAscending = (entries: ReadonlyArray<EntryRecord>): boolean => {
  if (entries.length <= 1 || orderedEntries.has(entries)) return true
  for (let i = 1; i < entries.length; i++) if (entries[i]!.id <= entries[i - 1]!.id) return false
  orderedEntries.add(entries)
  return true
}

const oldestId = (entries: ReadonlyArray<EntryRecord>) => {
  if (entries.length === 0) return undefined
  if (orderedEntries.has(entries)) return entries[0]!.id
  let oldest = entries[0]!.id, ascending = true
  for (let i = 1; i < entries.length; i++) {
    const id = entries[i]!.id
    if (id <= entries[i - 1]!.id) ascending = false
    if (id < oldest) oldest = id
  }
  if (ascending) orderedEntries.add(entries)
  return oldest
}

/** `earlier`: the agent has older entries than the snapshot's. Older ones loaded before stay in front of a fresh snapshot. */
export const fromSnapshot = (snapshot: SnapshotEvent, previous: TranscriptState = emptyTranscript, earlier = previous.earlier): TranscriptState => {
  const oldest = oldestId(snapshot.entries)
  const kept = oldest === undefined ? [] : previous.entries.filter((entry) => entry.id < oldest)
  const entries = kept.length ? [...kept, ...snapshot.entries] : snapshot.entries
  if (kept.length === 0) isStrictlyAscending(entries)
  else if (isStrictlyAscending(kept) && orderedEntries.has(snapshot.entries)) orderedEntries.add(entries)
  const tools: Record<string, LiveTool> = {}
  for (let i = 0; i < snapshot.tools.length; i++) {
    const slot = snapshot.tools[i]!
    tools[slot.callId] = { callId: slot.callId, name: slot.name, status: slot.status, output: slot.output ?? "", details: slot.details }
  }
  return {
    entries,
    streaming: snapshot.generation?.message ? structuredClone(snapshot.generation.message) : null,
    tools,
    running: snapshot.run !== undefined,
    queued: snapshot.inbox.length,
    retry: snapshot.generation?.retry ?? null,
    error: null,
    loaded: true,
    artifacts: previous.artifacts,
    savingArtifacts: previous.savingArtifacts,
    queue: previous.queue,
    queueHeld: previous.queueHeld,
    earlier: kept.length ? previous.earlier : earlier
  }
}

/** Older entries (chatHistory's) in front of the ones shown. */
export const withEarlier = (state: TranscriptState, older: ReadonlyArray<EntryRecord>, more: boolean): TranscriptState => {
  const oldest = oldestId(state.entries)
  const fresh = older.filter((entry) => oldest === undefined || entry.id < oldest)
  const entries = [...fresh, ...state.entries]
  if (isStrictlyAscending(fresh) && orderedEntries.has(state.entries)) orderedEntries.add(entries)
  return { ...state, entries, earlier: more }
}

/** Newer entries (`chatEntriesSince`'s) merged cleanly after what's already shown on reconnect. */
export const withNewer = (state: TranscriptState, newer: ReadonlyArray<EntryRecord>): TranscriptState => {
  if (newer.length === 0) return state
  const prev = state.entries
  if (prev.length === 0) {
    const out = [...newer]
    isStrictlyAscending(out)
    return { ...state, entries: out, loaded: true }
  }
  if (isStrictlyAscending(prev) && newer[0]!.id > prev[prev.length - 1]!.id && isStrictlyAscending(newer)) {
    const next = [...prev, ...newer]
    orderedEntries.add(next)
    appendLineage.set(next, { prev, added: newer })
    return { ...state, entries: next, loaded: true }
  }
  const existing = new Set(prev.map((e) => e.id))
  const fresh: EntryRecord[] = []
  for (const entry of newer) if (!existing.has(entry.id)) { existing.add(entry.id); fresh.push(entry) }
  if (fresh.length === 0) return state
  const next = [...prev, ...fresh]
  appendLineage.set(next, { prev, added: fresh })
  return { ...state, entries: next, loaded: true }
}

const appendEntry = (entries: ReadonlyArray<EntryRecord>, entry: EntryRecord): ReadonlyArray<EntryRecord> => {
  if (entries.length === 0) { const next = [entry]; orderedEntries.add(next); return next }
  if (isStrictlyAscending(entries)) {
    const lastId = entries[entries.length - 1]!.id
    if (entry.id > lastId) {
      const next = [...entries, entry]
      orderedEntries.add(next)
      appendLineage.set(next, { prev: entries, added: [entry] })
      return next
    }
    if (entry.id === lastId) return entries
  }
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i]!.id === entry.id) return entries
  const next = [...entries, entry]
  appendLineage.set(next, { prev: entries, added: [entry] })
  return next
}

const UNSAFE_KEYS = new Set<string | number>(["__proto__", "constructor", "prototype"])

/** Returns a shallow path-cloned copy of `target` with `delta` appended at `path`, creating objects on the way. */
const appendAtPath = (target: ToolCall["arguments"], path: ReadonlyArray<string | number>, delta: string): ToolCall["arguments"] => {
  if (path.length === 0 || path.some((key) => UNSAFE_KEYS.has(key))) return target
  const root: Record<string | number, unknown> = { ...target }
  let node: Record<string | number, unknown> = root
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i]!
    const next = Object.hasOwn(node, key) ? node[key] : undefined
    const copy = (Array.isArray(next) ? [...next] : isObject(next) ? { ...next } : {}) as Record<string | number, unknown>
    node[key] = copy
    node = copy
  }
  const last = path[path.length - 1]!
  const current = Object.hasOwn(node, last) ? node[last] : undefined
  node[last] = (typeof current === "string" ? current : "") + delta
  return root as ToolCall["arguments"]
}

const applyMessageUpdate = (message: AssistantMessage, changes: Extract<AgentEvent, { type: "message_update" }>["changes"]) => {
  // Shallow-copy only the message shell and the blocks touched by this batch instead of deep-cloning the whole message on every token.
  let next: AssistantMessage = { ...message, content: message.content.slice() }
  let ownedSingle = -1
  let ownedSet: Set<number> | null = null
  const isOwned = (index: number) => index === ownedSingle || (ownedSet !== null && ownedSet.has(index))
  const markOwned = (index: number) => {
    if (ownedSingle === -1 || ownedSingle === index) ownedSingle = index
    else {
      if (!ownedSet) ownedSet = new Set<number>([ownedSingle])
      ownedSet.add(index)
    }
  }
  const ownBlock = (index: number) => {
    if (isOwned(index)) return next.content[index]
    const block = next.content[index]
    if (!block) return undefined
    const copy = { ...block }
    next.content[index] = copy
    markOwned(index)
    return copy
  }
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i]!
    switch (change.type) {
      case "message":
        next = structuredClone(change.message)
        ownedSingle = -1
        ownedSet = null
        break
      case "text_start":
      case "thinking_start":
      case "toolcall_start":
      case "block":
        next.content[change.contentIndex] = structuredClone(change.block)
        markOwned(change.contentIndex)
        break
      case "text_delta": {
        if (!change.delta) break
        const block = ownBlock(change.contentIndex)
        if (block?.type === "text") block.text += change.delta
        break
      }
      case "thinking_delta": {
        if (!change.delta) break
        const block = ownBlock(change.contentIndex)
        if (block?.type === "thinking") block.thinking += change.delta
        break
      }
      case "toolcall_delta": {
        const block = ownBlock(change.contentIndex)
        if (block?.type === "toolCall") {
          block.arguments = appendAtPath(block.arguments, change.path, change.delta)
        }
        break
      }
    }
  }
  return next
}

const updateTool = (state: TranscriptState, callId: string, update: (tool: LiveTool) => LiveTool, name = "tool") => {
  const current = state.tools[callId] ?? { callId, name, status: "running" as const, output: "" }
  return { ...state, tools: { ...state.tools, [callId]: update(current) } }
}

export const applyEvent = (state: TranscriptState, event: AgentEvent): TranscriptState => {
  switch (event.type) {
    case "snapshot":
      return fromSnapshot(event, state)
    case "run_start":
      return { ...state, running: true, error: null }
    case "run_end":
      return { ...state, running: false, streaming: null, tools: {}, retry: null }
    case "message_start":
      return event.message.role === "assistant" ? { ...state, streaming: structuredClone(event.message) } : state
    case "message_update":
      return state.streaming ? { ...state, streaming: applyMessageUpdate(state.streaming, event.changes) } : state
    case "message_end":
      return { ...state, streaming: null, entries: appendEntry(state.entries, event.entry) }
    case "entry_appended":
      return { ...state, entries: appendEntry(state.entries, event.entry) }
    case "tool_execution_start":
      if (event.parentToolCallId) return state
      return updateTool(state, event.toolCallId, (tool) => ({ ...tool, name: event.toolName, status: "running", args: event.args }), event.toolName)
    case "tool_execution_update": {
      if (event.parentToolCallId) return state
      return updateTool(state, event.toolCallId, (tool) => {
        let output = tool.output
        if (event.output && "set" in event.output) output = event.output.set
        else if (event.output) output = output.slice(event.output.trimStart ?? 0) + (event.output.append ?? "")
        return { ...tool, output, details: event.details ?? tool.details }
      }, event.toolName)
    }
    case "tool_execution_end": {
      if (event.parentToolCallId) return state
      const withTool = updateTool(state, event.toolCallId, (tool) => ({ ...tool, status: "done" }), event.toolName)
      return event.entry ? { ...withTool, entries: appendEntry(withTool.entries, event.entry) } : withTool
    }
    case "inbox_update":
      return { ...state, queued: event.items.length }
    case "auto_retry_start":
      return { ...state, retry: { at: event.at, error: event.errorMessage } }
    case "auto_retry_end":
      return { ...state, retry: null }
    case "task_failed":
      return { ...state, error: event.message }
    default:
      return state
  }
}

// ── Reading entries ─────────────────────────────────────────────────────────

export type DisplayItem =
  | {
      readonly kind: "user"
      readonly id: string
      readonly text: string
      readonly images: number
      /** Files attached to it (names and types; their text isn't shown). Absent without any. */
      readonly files?: ReadonlyArray<AttachedFile>
      /** Its images: `data` inline when small, else `ref` to load it by (see transcriptImage). Absent without any. */
      readonly imageParts?: ReadonlyArray<{ readonly mimeType: string; readonly data: string; readonly ref?: string }>
    }
  /** One reply: the assistant messages between two user messages, the last one possibly still streaming. */
  | { readonly kind: "assistant"; readonly id: string; readonly messages: ReadonlyArray<AssistantMessage>; readonly streaming: boolean; readonly endedAt: number | null }
  /** A summary or reset: where the model's context starts again. `summary`: what the model was given instead. */
  | { readonly kind: "divider"; readonly id: string; readonly label: string; readonly summary?: string }

const userText = (message: UserMessage) => {
  if (typeof message.content === "string") {
    const { text, files } = splitAttachments(message.content)
    return { text, images: 0, ...(files.length > 0 && { files }) }
  }
  const { text, files } = splitAttachments(message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"))
  const imageParts = message.content.flatMap((part) =>
    part.type === "image" ? [{ mimeType: part.mimeType, data: part.data, ...((part as { ref?: string }).ref && { ref: (part as { ref?: string }).ref }) }] : []
  )
  return { text, images: imageParts.length, ...(files.length > 0 && { files }), ...(imageParts.length > 0 && { imageParts }) }
}

const toolResultsCache = new WeakMap<ReadonlyArray<EntryRecord>, Map<string, ToolResultMessage>>()

export const toolResults = (entries: ReadonlyArray<EntryRecord>) => {
  const hit = toolResultsCache.get(entries)
  if (hit) return hit
  const link = appendLineage.get(entries)
  const prevMap = link ? toolResultsCache.get(link.prev) : undefined
  if (prevMap && link) {
    let next: Map<string, ToolResultMessage> | null = null
    for (const entry of link.added) {
      for (const message of entry.model ?? []) {
        if (message.role === "toolResult") (next ??= new Map(prevMap)).set(message.toolCallId, message)
      }
    }
    const result = next ?? prevMap
    toolResultsCache.set(entries, result)
    return result
  }
  const results = new Map<string, ToolResultMessage>()
  for (const entry of entries) for (const message of entry.model ?? []) if (message.role === "toolResult") results.set(message.toolCallId, message)
  toolResultsCache.set(entries, results)
  return results
}

/** What a summary or reset gave the model: the summary without Pi's wrapper, or the handoff. */
const summaryText = (entry: EntryRecord) => {
  const text = (entry.model ?? []).flatMap((message) => (message.role === "user" ? [userText(message).text] : [])).join("\n\n")
  return (/<summary>\n?([\s\S]*?)\n?<\/summary>\s*$/.exec(text)?.[1] ?? text).trim()
}

// Per-entry memoization for user/divider items so `memo(UserRow)` keeps stable references when new entries arrive.
const userItemCache = new WeakMap<UserMessage, Extract<DisplayItem, { kind: "user" }>>()
const dividerItemCache = new WeakMap<EntryRecord, Extract<DisplayItem, { kind: "divider" }>>()
const recordedItemsCache = new WeakMap<ReadonlyArray<EntryRecord>, DisplayItem[]>()

function appendDisplayEntries(items: DisplayItem[], slice: ReadonlyArray<EntryRecord>, copyLastMessages: boolean): void {
  let lastCloned = !copyLastMessages
  const addAssistant = (id: string, message: AssistantMessage) => {
    const last = items.length > 0 ? items[items.length - 1] : undefined
    const ended = message.timestamp + (message.durationMs ?? 0)
    if (last?.kind === "assistant") {
      const msgs = lastCloned ? (last.messages as AssistantMessage[]) : [...last.messages]
      lastCloned = true
      msgs.push(message)
      items[items.length - 1] = { ...last, messages: msgs, endedAt: ended }
    } else {
      lastCloned = true
      items.push({ kind: "assistant", id, messages: [message], streaming: false, endedAt: ended })
    }
  }
  for (let e = 0; e < slice.length; e++) {
    const entry = slice[e]!
    // A summary's text (and a reset's handoff) is a user message for the model, not something you said.
    if (entry.kind === "pi.reset" || entry.kind === "pi.compaction") {
      let divider = dividerItemCache.get(entry)
      if (!divider) {
        const summary = summaryText(entry)
        const label = entry.kind === "pi.reset" ? "Context reset" : "Earlier messages summarized"
        divider = { kind: "divider", id: String(entry.id), label, ...(summary && { summary }) }
        dividerItemCache.set(entry, divider)
      }
      lastCloned = true
      items.push(divider)
      continue
    }
    const model = entry.model
    if (!model) continue
    for (let index = 0; index < model.length; index++) {
      const message = model[index]!
      const id = `${entry.id}:${index}`
      if (message.role === "user") {
        lastCloned = true
        let userItem = userItemCache.get(message)
        if (!userItem || userItem.id !== id) {
          userItem = { kind: "user", id, ...userText(message) }
          userItemCache.set(message, userItem)
        }
        items.push(userItem)
      } else if (message.role === "assistant") {
        addAssistant(id, message)
      } else if (message.role === "toolResult") {
        const last = items.length > 0 ? items[items.length - 1] : undefined
        if (last?.kind === "assistant") {
          items[items.length - 1] = { ...last, endedAt: Math.max(last.endedAt ?? 0, message.timestamp) }
        }
      }
    }
  }
}

/** Display items for recorded entries only; memoized incrementally on append lineage so marathon chats stay O(1). */
export const recordedDisplayItems = (entries: ReadonlyArray<EntryRecord>): DisplayItem[] => {
  const hit = recordedItemsCache.get(entries)
  if (hit) return hit
  const link = appendLineage.get(entries)
  const prevItems = link ? recordedItemsCache.get(link.prev) : undefined
  if (prevItems && link) {
    const items = prevItems.slice()
    appendDisplayEntries(items, link.added, true)
    recordedItemsCache.set(entries, items)
    return items
  }
  const items: DisplayItem[] = []
  appendDisplayEntries(items, entries, false)
  recordedItemsCache.set(entries, items)
  return items
}

/** Appends the live streaming message onto precomputed `recordedDisplayItems` without re-scanning older entries. */
export const displayItemsWithStreaming = (recorded: ReadonlyArray<DisplayItem>, streaming: AssistantMessage | null): DisplayItem[] => {
  if (!streaming) return recorded as DisplayItem[]
  const len = recorded.length
  const last = len > 0 ? recorded[len - 1] : undefined
  if (last?.kind === "assistant") {
    const out = recorded.slice()
    out[len - 1] = { ...last, messages: [...last.messages, streaming], streaming: true, endedAt: last.endedAt }
    return out
  }
  return [...recorded, { kind: "assistant", id: "streaming", messages: [streaming], streaming: true, endedAt: null }]
}

export const displayItems = (state: TranscriptState): DisplayItem[] =>
  displayItemsWithStreaming(recordedDisplayItems(state.entries), state.streaming)
