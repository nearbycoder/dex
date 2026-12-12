import type { EntryRecord } from "@earendil-works/pi-durable"
import type { DexState, SessionMeta } from "~/shared/protocol"
import type { SearchHit } from "~/shared/search"
import type { Workspace, WorkspaceChange } from "./workspace"

const strictUtf8 = new TextDecoder("utf-8", { fatal: true })

/** A file's text for search: none for a big file, or one that isn't text. */
const searchableText = (bytes: Uint8Array | undefined) => {
  if (!bytes || bytes.length > 32_000) return ""
  try {
    return strictUtf8.decode(bytes)
  } catch {
    return ""
  }
}

interface FtsRow {
  kind: string
  item_id: string
  title: string
  subtitle: string
  body: string
  route: string
  updated_at: number
  [key: string]: SqlStorageValue
}

const MAX_BODY_CHARS = 8_000

/** Converts a user search string into safe FTS5 prefix tokens (`"foo"* "bar"*`). */
export function buildFtsQuery(raw: string): string {
  const terms = raw
    .trim()
    .split(/\s+/)
    .map((term) => term.replace(/["*^():]/g, "").trim())
    .filter(Boolean)
    .slice(0, 8)
  if (terms.length === 0) return ""
  return terms.map((term) => `"${term}"*`).join(" ")
}

const RE_ESCAPE = /[.*+?^${}()|[\]\\]/g
let lastSnippetQuery = ""
let lastSnippetRegex: RegExp | null = null

/** Extracts a short snippet centered around the first matching token without normalizing/lowercasing the whole body. */
export function buildSnippet(body: string, query: string, maxLen = 140): string {
  const len = body.length
  if (len === 0) return ""
  let rx: RegExp | null
  if (query === lastSnippetQuery) {
    rx = lastSnippetRegex
  } else {
    const terms = query.trim().split(/\s+/).filter(Boolean)
    if (terms.length === 0) {
      rx = null
    } else {
      const pattern = terms.length === 1
        ? terms[0]!.replace(RE_ESCAPE, "\\$&")
        : terms.map((t) => t.replace(RE_ESCAPE, "\\$&")).join("|")
      rx = new RegExp(pattern, "i")
    }
    lastSnippetQuery = query
    lastSnippetRegex = rx
  }
  const rawIdx = rx ? body.search(rx) : -1
  if (rawIdx < 0) {
    // Only normalize the prefix needed to produce `maxLen` collapsed characters.
    let end = Math.min(len, maxLen * 3 + 32)
    let clean = body.slice(0, end).replace(/\s+/g, " ").trim()
    while (clean.length < maxLen && end < len) {
      end = Math.min(len, end * 2)
      clean = body.slice(0, end).replace(/\s+/g, " ").trim()
    }
    return clean.slice(0, maxLen)
  }
  // Normalize only a bounded window around `rawIdx` instead of the entire 8–32 KB document.
  const winStart = Math.max(0, rawIdx - 120)
  const winEnd = Math.min(len, rawIdx + maxLen * 2 + 80)
  const before = body.slice(winStart, rawIdx).replace(/\s+/g, " ")
  const after = body.slice(rawIdx, winEnd).replace(/\s+/g, " ")
  const joined = `${before}${after}`
  const trimmedLead = winStart === 0 ? joined.length - joined.trimStart().length : 0
  const clean = winStart === 0 ? joined.trimStart() : joined
  const cleanEnd = winEnd === len ? clean.trimEnd() : clean
  const matchPos = Math.max(0, before.length - trimmedLead)
  const start = Math.max(0, matchPos - 40)
  const end = Math.min(cleanEnd.length, start + maxLen)
  const hasPrefix = winStart > 0 || start > 0
  const hasSuffix = winEnd < len || end < cleanEnd.length
  return `${hasPrefix ? "…" : ""}${cleanEnd.slice(start, end)}${hasSuffix ? "…" : ""}`
}

/** Extracts searchable plain text from recent user/assistant transcript entries. */
export function extractTranscriptText(entries: ReadonlyArray<EntryRecord>, maxChars = MAX_BODY_CHARS): string {
  const chunks: string[] = []
  let total = 0
  for (let i = entries.length - 1; i >= 0 && chunks.length < 32 && total < maxChars; i--) {
    const entry = entries[i]
    if (!entry?.model) continue
    for (const msg of entry.model) {
      if (msg.role !== "user" && msg.role !== "assistant") continue
      const content = msg.content
      let text = ""
      if (typeof content === "string") {
        text = content
      } else if (Array.isArray(content)) {
        text = content
          .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
          .join(" ")
      }
      const clean = text.replace(/\s+/g, " ").trim()
      if (!clean) continue
      const take = clean.slice(0, Math.min(800, maxChars - total))
      chunks.push(take)
      total += take.length + 1
      if (total >= maxChars) break
    }
  }
  return chunks.reverse().join("\n")
}

/**
 * Full-text search index backed by SQLite FTS5 inside the user's Durable Object (with graceful fallback
 * to in-memory scoring if FTS5 is unavailable). Incrementally indexes chat transcripts, workspace files,
 * agents, spaces, sidekicks, and MCP servers for instant `<10ms` `⌘K` lookups.
 */
export class SearchIndex {
  private readonly sql: SqlStorage
  private readonly ftsEnabled: boolean
  private initialized = false
  private metaSyncedAt = 0
  private lastSessions: DexState["sessions"] | undefined
  private lastAgents: DexState["agents"] | undefined
  private lastSpaces: DexState["spaces"] | undefined
  private lastCharacters: DexState["characters"] | undefined
  private lastMcp: DexState["mcp"] | undefined

  constructor(sql: SqlStorage, { skipInit = false } = {}) {
    this.sql = sql
    let ok = false
    try {
      if (!skipInit) {
        sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS dex_search_fts USING fts5(
          kind UNINDEXED,
          item_id UNINDEXED,
          title,
          subtitle,
          body,
          route UNINDEXED,
          updated_at UNINDEXED,
          tokenize = 'unicode61'
        )`)
        sql.exec(`CREATE TABLE IF NOT EXISTS dex_search_map (
          kind TEXT NOT NULL,
          item_id TEXT NOT NULL,
          fts_rowid INTEGER NOT NULL,
          PRIMARY KEY (kind, item_id)
        )`)
        sql.exec(`CREATE INDEX IF NOT EXISTS dex_search_map_kind ON dex_search_map (kind)`)
        // One-time backfill for existing FTS rows created before dex_search_map existed.
        if (
          sql.exec(`SELECT 1 FROM dex_search_map LIMIT 1`).toArray().length === 0 &&
          sql.exec(`SELECT 1 FROM dex_search_fts LIMIT 1`).toArray().length > 0
        ) {
          sql.exec(`INSERT OR REPLACE INTO dex_search_map (kind, item_id, fts_rowid) SELECT kind, item_id, rowid FROM dex_search_fts`)
        }
      }
      ok = true
    } catch {
      ok = false
    }
    this.ftsEnabled = ok
  }

  private insertRow(doc: { kind: SearchHit["kind"]; id: string; title: string; subtitle: string; body: string; route: string; updatedAt: number }) {
    this.sql.exec(
      `INSERT INTO dex_search_fts (kind, item_id, title, subtitle, body, route, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      doc.kind,
      doc.id,
      doc.title.slice(0, 200),
      doc.subtitle.slice(0, 200),
      doc.body.slice(0, MAX_BODY_CHARS),
      doc.route,
      doc.updatedAt
    )
    const rowid = this.sql.exec<{ id: number }>(`SELECT last_insert_rowid() AS id`).one().id
    this.sql.exec(
      `INSERT OR REPLACE INTO dex_search_map (kind, item_id, fts_rowid) VALUES (?, ?, ?)`,
      doc.kind,
      doc.id,
      rowid
    )
  }

  /** Deletes one document from FTS5 by its indexed rowid (O(log N) instead of a full FTS content scan). */
  private deleteRow(kind: SearchHit["kind"], id: string) {
    const mapped = this.sql
      .exec<{ fts_rowid: number }>(`SELECT fts_rowid FROM dex_search_map WHERE kind = ? AND item_id = ?`, kind, id)
      .toArray()[0]
    if (mapped) {
      this.sql.exec(`DELETE FROM dex_search_fts WHERE rowid = ?`, mapped.fts_rowid)
      this.sql.exec(`DELETE FROM dex_search_map WHERE kind = ? AND item_id = ?`, kind, id)
    }
  }

  /** Deletes all documents of the given kinds in one SQL statement per kind using the indexed map table. */
  private deleteKinds(kinds: readonly SearchHit["kind"][]) {
    for (const kind of kinds) {
      this.sql.exec(`DELETE FROM dex_search_fts WHERE rowid IN (SELECT fts_rowid FROM dex_search_map WHERE kind = ?)`, kind)
      this.sql.exec(`DELETE FROM dex_search_map WHERE kind = ?`, kind)
    }
  }

  /** Upserts a single document in the FTS5 index (e.g. when a chat receives a message or a workspace file is written). */
  upsert(doc: { kind: SearchHit["kind"]; id: string; title: string; subtitle: string; body: string; route: string; updatedAt: number }) {
    if (!this.ftsEnabled) return
    try {
      this.deleteRow(doc.kind, doc.id)
      this.insertRow(doc)
    } catch {
      // Never fail a primary write because of an index hiccup.
    }
  }

  /** Incrementally indexes a chat's recent transcript turns so `⌘K` finds any past message in that chat. */
  indexSessionTranscript(session: Pick<SessionMeta, "id" | "title" | "model" | "updatedAt" | "lastReply">, entries: ReadonlyArray<EntryRecord>) {
    const body = extractTranscriptText(entries) || (session.lastReply ?? "")
    this.upsert({
      kind: "chat",
      id: session.id,
      title: session.title,
      subtitle: session.model,
      body,
      route: `/chat/${session.id}`,
      updatedAt: session.updatedAt
    })
  }

  /** Keeps workspace files current as they change, whoever changed them (the Files page, a chat's tools, a shell). */
  fileChanged(change: WorkspaceChange) {
    for (const path of change.removed) this.remove("file", path)
    for (const [path, bytes] of change.written) {
      this.upsert({
        kind: "file",
        id: path,
        title: path.replace(/^\/workspace\//, ""),
        subtitle: `${bytes.length} B`,
        body: searchableText(bytes),
        route: `/files?path=${encodeURIComponent(path)}`,
        updatedAt: change.mtime
      })
    }
  }

  remove(kind: SearchHit["kind"], id: string) {
    if (!this.ftsEnabled) return
    try {
      this.deleteRow(kind, id)
    } catch {}
  }

  /** Seeds missing items on first query and refreshes lightweight metadata without wiping indexed chat transcripts. */
  private syncIfStale(state: DexState, workspace: Workspace) {
    if (!this.ftsEnabled) return
    const now = Date.now()
    if (this.initialized && now - this.metaSyncedAt < 30_000) return
    this.metaSyncedAt = now
    try {
      // Preserve full chat transcripts already indexed incrementally; only seed missing chats (and prune deleted ones)
      // when the sessions slice has changed.
      if (!this.initialized || this.lastSessions !== state.sessions) {
        const indexedChats = new Set(
          this.sql
            .exec<{ item_id: string }>(`SELECT item_id FROM dex_search_map WHERE kind = 'chat'`)
            .toArray()
            .map((row) => row.item_id)
        )
        const currentIds = new Set<string>()
        for (const session of state.sessions) {
          currentIds.add(session.id)
          if (!indexedChats.has(session.id)) {
            this.insertRow({
              kind: "chat",
              id: session.id,
              title: session.title,
              subtitle: session.model,
              body: session.lastReply ?? "",
              route: `/chat/${session.id}`,
              updatedAt: session.updatedAt
            })
          }
        }
        for (const id of indexedChats) {
          if (!currentIds.has(id)) this.deleteRow("chat", id)
        }
        this.lastSessions = state.sessions
      }
      // Refresh lightweight entity rows only when their slices changed (and insert directly after bulk DELETE).
      if (
        !this.initialized ||
        this.lastAgents !== state.agents ||
        this.lastSpaces !== state.spaces ||
        this.lastCharacters !== state.characters ||
        this.lastMcp !== state.mcp
      ) {
        this.deleteKinds(["agent", "space", "sidekick", "mcp"])
        for (const agent of state.agents) {
          this.insertRow({ kind: "agent", id: agent.id, title: agent.name, subtitle: agent.description || agent.model, body: agent.instructions, route: `/agents/${agent.id}`, updatedAt: agent.updatedAt })
        }
        for (const space of state.spaces ?? []) {
          this.insertRow({ kind: "space", id: space.id, title: space.name, subtitle: space.goal || "Space", body: space.goal, route: `/chat/${space.sessionId}`, updatedAt: space.updatedAt })
        }
        for (const character of state.characters) {
          this.insertRow({ kind: "sidekick", id: character.id, title: character.name, subtitle: character.tagline || "Sidekick", body: `${character.persona}\n${character.instructions}`, route: `/chat/${character.sessionId}`, updatedAt: character.updatedAt })
        }
        for (const server of state.mcp) {
          const toolNames = server.tools.map((tool) => `${tool.name} ${tool.description}`).join(" ")
          const resourceNames = (server.resources ?? []).map((res) => `${res.name} ${res.uri}`).join(" ")
          this.insertRow({ kind: "mcp", id: server.id, title: server.name, subtitle: `${server.tools.length} tools · ${server.status}`, body: `${server.url} ${toolNames} ${resourceNames}`, route: `/mcp/${server.id}`, updatedAt: server.updatedAt })
        }
        this.lastAgents = state.agents
        this.lastSpaces = state.spaces
        this.lastCharacters = state.characters
        this.lastMcp = state.mcp
      }
      if (!this.initialized) {
        this.deleteKinds(["file"])
        for (const file of workspace.list().slice(0, 200)) {
          const rel = file.path.replace(/^\/workspace\//, "")
          const text = file.size <= 32_000 ? searchableText(workspace.read(file.path)) : ""
          this.insertRow({ kind: "file", id: file.path, title: rel, subtitle: `${file.size} B`, body: text, route: `/files?path=${encodeURIComponent(file.path)}`, updatedAt: file.mtime })
        }
        this.initialized = true
      }
    } catch {
      this.metaSyncedAt = 0
    }
  }

  /** Searches chats, workspace files, agents, spaces, sidekicks, and MCP servers in <50ms. */
  query(rawQuery: string, state: DexState, workspace: Workspace, limit = 20): SearchHit[] {
    const clean = rawQuery.trim()
    if (!clean) return []
    const cap = Math.max(1, Math.min(50, Math.floor(limit)))
    const ftsQuery = buildFtsQuery(clean)

    if (this.ftsEnabled && ftsQuery) {
      this.syncIfStale(state, workspace)
      try {
        const rows = this.sql
          .exec<FtsRow>(
            `SELECT kind, item_id, title, subtitle, body, route, updated_at
             FROM dex_search_fts
             WHERE dex_search_fts MATCH ?
             ORDER BY bm25(dex_search_fts, 0.0, 0.0, 4.0, 2.0, 1.0, 0.0, 0.0), updated_at DESC
             LIMIT ?`,
            ftsQuery,
            cap
          )
          .toArray()
        return rows.map((row) => ({
          kind: row.kind as SearchHit["kind"],
          id: row.item_id,
          title: row.title,
          subtitle: row.subtitle,
          ...(row.body ? { snippet: buildSnippet(row.body, clean) } : {}),
          route: row.route,
          updatedAt: row.updated_at
        }))
      } catch {
        // Fall through to substring search below if FTS query syntax was rejected.
      }
    }

    // Fallback substring scoring
    const needle = clean.toLowerCase()
    const hits: Array<SearchHit & { score: number }> = []
    const scoreText = (title: string, body: string) => {
      if (title.toLowerCase().includes(needle)) return 3
      if (body && body.toLowerCase().includes(needle)) return 1
      return 0
    }
    for (const session of state.sessions) {
      const score = scoreText(session.title, session.lastReply ?? "")
      if (score) hits.push({ kind: "chat", id: session.id, title: session.title, subtitle: session.model, snippet: session.lastReply ? buildSnippet(session.lastReply, clean) : undefined, route: `/chat/${session.id}`, updatedAt: session.updatedAt, score })
    }
    for (const file of workspace.list().slice(0, 200)) {
      const rel = file.path.replace(/^\/workspace\//, "")
      const text = file.size <= 32_000 ? searchableText(workspace.read(file.path)) : ""
      const score = scoreText(rel, text)
      if (score) hits.push({ kind: "file", id: file.path, title: rel, subtitle: "Workspace file", snippet: text ? buildSnippet(text, clean) : undefined, route: `/files?path=${encodeURIComponent(file.path)}`, updatedAt: file.mtime, score })
    }
    for (const agent of state.agents) {
      const score = scoreText(agent.name, `${agent.description} ${agent.instructions}`)
      if (score) hits.push({ kind: "agent", id: agent.id, title: agent.name, subtitle: agent.description || agent.model, route: `/agents/${agent.id}`, updatedAt: agent.updatedAt, score })
    }
    for (const space of state.spaces ?? []) {
      const score = scoreText(space.name, space.goal)
      if (score) hits.push({ kind: "space", id: space.id, title: space.name, subtitle: space.goal || "Space", route: `/chat/${space.sessionId}`, updatedAt: space.updatedAt, score })
    }
    for (const server of state.mcp) {
      const body = `${server.url} ${server.tools.map((t) => t.name).join(" ")} ${(server.resources ?? []).map((r) => `${r.name} ${r.uri}`).join(" ")}`
      const score = scoreText(server.name, body)
      if (score) hits.push({ kind: "mcp", id: server.id, title: server.name, subtitle: `${server.tools.length} tools · ${server.status}`, route: `/mcp/${server.id}`, updatedAt: server.updatedAt, score })
    }
    return hits
      .sort((a, b) => b.score - a.score || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, cap)
      .map(({ score: _score, ...hit }) => hit)
  }
}
