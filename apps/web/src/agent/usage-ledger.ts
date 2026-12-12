import type { AssistantMessage, Usage } from "@earendil-works/pi-ai"
import { dexProvider, type ModelProvider } from "~/shared/models"
import { BOAT_HOURLY, type BoatUsage, type ClineUsage } from "~/shared/usage"

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

interface LlmRow {
  at: number
  session_id: string
  model: string
  input: number
  output: number
  cache_read: number
  total_tokens: number
  cost: number
  [key: string]: SqlStorageValue
}

interface RunRow {
  id: number
  sandbox_id: string
  size: string
  started_at: number
  ended_at: number | null
  [key: string]: SqlStorageValue
}

export const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** Fast memoized UTC date string keyed by integer day number, avoiding per-row Date/toISOString allocations. */
const makeDayCache = () => {
  const days = new Map<number, string>()
  return (ms: number): string => {
    const dayNum = Math.floor(ms / DAY_MS)
    let key = days.get(dayNum)
    if (key === undefined) {
      key = utcDate(dayNum * DAY_MS)
      days.set(dayNum, key)
    }
    return key
  }
}

/** Every UTC date from `since` to `until`, inclusive. */
export const datesBetween = (since: number, until: number) => {
  const dates: string[] = []
  for (let day = Date.parse(utcDate(since)); day <= until; day += DAY_MS) dates.push(utcDate(day))
  return dates
}

/**
 * What Dex has used: one row per model response (tokens and their list-price
 * cost) and one row per VM run. Cloudflare usage is read from its analytics
 * API instead, since Cloudflare measures it.
 */
export class UsageLedger {
  constructor(private readonly sql: SqlStorage, { skipInit = false } = {}) {
    if (skipInit) return
    sql.exec(`CREATE TABLE IF NOT EXISTS dex_usage_llm (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, session_id TEXT NOT NULL, model TEXT NOT NULL,
      input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL, cost REAL NOT NULL, dedupe TEXT UNIQUE)`)
    sql.exec(`CREATE INDEX IF NOT EXISTS dex_usage_llm_at ON dex_usage_llm (at)`)
    // Which subscription served each response (added with OpenCode Go; older rows are ClinePass's).
    const columns = sql.exec<{ name: string }>(`PRAGMA table_info(dex_usage_llm)`).toArray().map((column) => column.name)
    if (!columns.includes("provider")) sql.exec(`ALTER TABLE dex_usage_llm ADD COLUMN provider TEXT`)
    sql.exec(`CREATE INDEX IF NOT EXISTS dex_usage_llm_provider_at ON dex_usage_llm (provider, at)`)
    sql.exec(`CREATE TABLE IF NOT EXISTS dex_vm_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sandbox_id TEXT NOT NULL, size TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER)`)
    sql.exec(`CREATE INDEX IF NOT EXISTS dex_vm_runs_open ON dex_vm_runs (sandbox_id, ended_at)`)
    sql.exec(`CREATE INDEX IF NOT EXISTS dex_vm_runs_range ON dex_vm_runs (started_at, ended_at)`)
    sql.exec(`CREATE INDEX IF NOT EXISTS dex_vm_runs_ended ON dex_vm_runs (ended_at)`)
  }

  // ── Model responses ───────────────────────────────────────────────────────

  /** `model` is Dex's id for it (see shared/models.ts): OpenCode's and ChatGPT's bare ids get their prefix. */
  private insertUsage(at: number, sessionId: string, provider: ModelProvider, model: string, usage: Usage, dedupe: string) {
    if (!usage.totalTokens) return
    const prefix = provider === "clinepass" ? "" : `${provider}/`
    const id = prefix && !model.startsWith(prefix) ? `${prefix}${model}` : model
    this.sql.exec(
      `INSERT OR IGNORE INTO dex_usage_llm (at, session_id, model, provider, input, output, cache_read, cache_write, total_tokens, cost, dedupe)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      at, sessionId, id, provider, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens, usage.cost.total, dedupe
    )
  }

  /** Called for every model response; replays after a restart are deduplicated. */
  recordResponse(sessionId: string, message: AssistantMessage) {
    this.insertUsage(
      message.timestamp || Date.now(),
      sessionId,
      dexProvider(message.provider),
      message.model,
      message.usage,
      `${sessionId}:${message.timestamp}:${message.responseId ?? ""}`
    )
  }

  /** One-time import of usage recorded before the ledger existed, dated at the chat's last activity. */
  backfill(sessionId: string, at: number, models: Readonly<Record<string, Usage>>) {
    for (const [key, usage] of Object.entries(models)) {
      // Keys are `provider/modelId`; model ids contain a slash themselves.
      const provider = dexProvider(key.slice(0, key.indexOf("/")))
      const model = key.slice(key.indexOf("/") + 1)
      this.insertUsage(at, sessionId, provider, model, usage, `backfill:${sessionId}:${key}`)
    }
  }

  /** Every subscription's usage, daily cost, and total daily tokens in a single range scan. */
  allModelUsage(
    since: number,
    until: number,
    titles: ReadonlyMap<string, string>
  ): {
    readonly byProvider: Record<ModelProvider, ClineUsage>
    readonly dailyByProvider: Record<ModelProvider, Map<string, number>>
    readonly tokensDaily: Map<string, { tokens: number; responses: number }>
  } {
    type Bucket = {
      responses: number
      input: number
      output: number
      cacheRead: number
      total: number
      cost: number
      byModel: Map<string, { model: string; responses: number; totalTokens: number; listCost: number }>
      byChat: Map<string, { sessionId: string; title: string; totalTokens: number; listCost: number }>
      daily: Map<string, number>
    }
    const empty = (): Bucket => ({
      responses: 0, input: 0, output: 0, cacheRead: 0, total: 0, cost: 0,
      byModel: new Map(), byChat: new Map(), daily: new Map()
    })
    const buckets: Record<ModelProvider, Bucket> = {
      clinepass: empty(),
      "opencode-go": empty(),
      chatgpt: empty(),
      commandcode: empty(),
      openrouter: empty()
    }
    const tokensDaily = new Map<string, { tokens: number; responses: number }>()
    const dayKeyOf = makeDayCache()
    const rows = this.sql.exec<LlmRow & { provider: string | null }>(
      `SELECT at, session_id, model, provider, input, output, cache_read, total_tokens, cost FROM dex_usage_llm
       WHERE at >= ? AND at <= ?`,
      since, until
    )
    for (const row of rows) {
      const provider = (row.provider as ModelProvider | null) ?? "clinepass"
      const bucket = buckets[provider] ?? buckets.clinepass
      bucket.responses++
      bucket.input += row.input
      bucket.output += row.output
      bucket.cacheRead += row.cache_read
      bucket.total += row.total_tokens
      bucket.cost += row.cost
      let model = bucket.byModel.get(row.model)
      if (!model) {
        model = { model: row.model, responses: 0, totalTokens: 0, listCost: 0 }
        bucket.byModel.set(row.model, model)
      }
      model.responses++
      model.totalTokens += row.total_tokens
      model.listCost += row.cost
      let chat = bucket.byChat.get(row.session_id)
      if (!chat) {
        chat = {
          sessionId: row.session_id,
          title: titles.get(row.session_id) ?? "Deleted chat",
          totalTokens: 0,
          listCost: 0
        }
        bucket.byChat.set(row.session_id, chat)
      }
      chat.totalTokens += row.total_tokens
      chat.listCost += row.cost
      const dayKey = dayKeyOf(row.at)
      bucket.daily.set(dayKey, (bucket.daily.get(dayKey) ?? 0) + row.cost)
      let dayTokens = tokensDaily.get(dayKey)
      if (!dayTokens) {
        dayTokens = { tokens: 0, responses: 0 }
        tokensDaily.set(dayKey, dayTokens)
      }
      dayTokens.tokens += row.total_tokens
      dayTokens.responses++
    }
    const finish = (bucket: Bucket): ClineUsage => ({
      responses: bucket.responses,
      inputTokens: bucket.input,
      outputTokens: bucket.output,
      cacheReadTokens: bucket.cacheRead,
      totalTokens: bucket.total,
      listCost: bucket.cost,
      byModel: [...bucket.byModel.values()].sort((a, b) => b.listCost - a.listCost),
      byChat: [...bucket.byChat.values()].sort((a, b) => b.listCost - a.listCost).slice(0, 10)
    })
    return {
      byProvider: {
        clinepass: finish(buckets.clinepass),
        "opencode-go": finish(buckets["opencode-go"]),
        chatgpt: finish(buckets.chatgpt),
        commandcode: finish(buckets.commandcode),
        openrouter: finish(buckets.openrouter)
      },
      dailyByProvider: {
        clinepass: buckets.clinepass.daily,
        "opencode-go": buckets["opencode-go"].daily,
        chatgpt: buckets.chatgpt.daily,
        commandcode: buckets.commandcode.daily,
        openrouter: buckets.openrouter.daily
      },
      tokensDaily
    }
  }

  /** One subscription's spend over several `[cutoff, until]` windows in one indexed aggregate scan. */
  modelSpends(provider: ModelProvider, cutoffs: readonly number[], until: number): number[] {
    if (!cutoffs.length) return []
    const earliest = Math.min(...cutoffs)
    // Avoid coalesce(provider, ...) so SQLite uses dex_usage_llm_provider_at (provider, at).
    const providerClause = provider === "clinepass" ? `(provider = 'clinepass' OR provider IS NULL)` : `provider = ?`
    const selectCols = cutoffs.map((_, i) => `COALESCE(SUM(CASE WHEN at >= ? THEN cost ELSE 0 END), 0) AS c${i}`).join(", ")
    const params: SqlStorageValue[] = [...cutoffs, earliest, until, ...(provider === "clinepass" ? [] : [provider])]
    const row = this.sql
      .exec<Record<string, number>>(
        `SELECT ${selectCols} FROM dex_usage_llm WHERE at >= ? AND at <= ? AND ${providerClause}`,
        ...params
      )
      .one()
    return cutoffs.map((_, i) => row[`c${i}`] ?? 0)
  }

  /** Total tokens and response count across a time window in SQLite (used by usageGlance). */
  tokensTotal(since: number, until: number): { tokens: number; responses: number } {
    const row = this.sql
      .exec<{ tokens: number; responses: number }>(
        `SELECT COALESCE(SUM(total_tokens), 0) AS tokens, COUNT(*) AS responses FROM dex_usage_llm WHERE at >= ? AND at <= ?`,
        since, until
      )
      .one()
    return { tokens: row.tokens ?? 0, responses: row.responses ?? 0 }
  }

  /** Tokens and responses per UTC day, across every subscription. */
  tokensDaily(since: number, until: number): Map<string, { tokens: number; responses: number }> {
    const daily = new Map<string, { tokens: number; responses: number }>()
    const dayKeyOf = makeDayCache()
    for (const row of this.sql.exec<{ at: number; total_tokens: number }>(`SELECT at, total_tokens FROM dex_usage_llm WHERE at >= ? AND at <= ?`, since, until)) {
      const dayKey = dayKeyOf(row.at)
      let day = daily.get(dayKey)
      if (!day) {
        day = { tokens: 0, responses: 0 }
        daily.set(dayKey, day)
      }
      day.tokens += row.total_tokens
      day.responses++
    }
    return daily
  }

  earliest(): number | null {
    const llm = this.sql.exec<{ at: number | null }>(`SELECT min(at) AS at FROM dex_usage_llm`).one().at
    const vm = this.sql.exec<{ at: number | null }>(`SELECT min(started_at) AS at FROM dex_vm_runs`).one().at
    const values = [llm, vm].filter((value): value is number => value !== null)
    return values.length ? Math.min(...values) : null
  }

  // ── VM runs ───────────────────────────────────────────────────────────────

  private openRun(sandboxId: string): RunRow | undefined {
    return this.sql.exec<RunRow>(`SELECT * FROM dex_vm_runs WHERE sandbox_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1`, sandboxId).toArray()[0]
  }

  /** A VM is running (billed from now) unless its run is already open. */
  runStarted(sandboxId: string, size: string) {
    if (this.openRun(sandboxId)) return
    this.sql.exec(`INSERT INTO dex_vm_runs (sandbox_id, size, started_at) VALUES (?, ?, ?)`, sandboxId, size, Date.now())
  }

  /** A VM stopped at `at` (when boat last changed its state, if known). */
  runEnded(sandboxId: string, at: number) {
    const run = this.openRun(sandboxId)
    if (!run) return
    this.sql.exec(`UPDATE dex_vm_runs SET ended_at = ? WHERE id = ?`, Math.max(run.started_at, Math.min(at, Date.now())), run.id)
  }

  /** VM runs clipped to the range, priced at boat's hourly rate for their size. */
  boatUsage(since: number, until: number): { usage: BoatUsage; daily: Map<string, number> } {
    const rows = this.sql
      .exec<RunRow>(`SELECT * FROM dex_vm_runs WHERE started_at <= ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at DESC`, until, since)
      .toArray()
    const daily = new Map<string, number>()
    const dayKeyOf = makeDayCache()
    const bySize = new Map<string, { size: string; hours: number; cost: number }>()
    const runs: Array<BoatUsage["runs"][number]> = []
    const now = Date.now()
    let hours = 0, cost = 0
    let hasOpenRun = false
    for (const row of rows) {
      if (row.ended_at === null) hasOpenRun = true
      const start = Math.max(row.started_at, since)
      const end = Math.min(row.ended_at ?? now, until)
      if (end <= start) continue
      const rate = BOAT_HOURLY[row.size] ?? BOAT_HOURLY.default!
      const runHours = (end - start) / HOUR_MS
      hours += runHours
      cost += runHours * rate
      let size = bySize.get(row.size)
      if (!size) {
        size = { size: row.size, hours: 0, cost: 0 }
        bySize.set(row.size, size)
      }
      size.hours += runHours
      size.cost += runHours * rate
      if (runs.length < 20) {
        runs.push({ startedAt: row.started_at, endedAt: row.ended_at, size: row.size, hours: runHours, cost: runHours * rate })
      }
      // Split the run across the UTC days it spans.
      for (let cursor = start; cursor < end; ) {
        const dayNum = Math.floor(cursor / DAY_MS)
        const dayKey = dayKeyOf(cursor)
        const dayEnd = (dayNum + 1) * DAY_MS
        const sliceEnd = Math.min(dayEnd, end)
        daily.set(dayKey, (daily.get(dayKey) ?? 0) + ((sliceEnd - cursor) / HOUR_MS) * rate)
        cursor = sliceEnd
      }
    }
    return {
      usage: {
        hours,
        cost,
        running: hasOpenRun || (until < now && this.sql.exec(`SELECT 1 FROM dex_vm_runs WHERE ended_at IS NULL LIMIT 1`).toArray().length > 0),
        bySize: [...bySize.values()],
        runs
      },
      daily
    }
  }
}
