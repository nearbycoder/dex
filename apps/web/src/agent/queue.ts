import type { ChatAttachment } from "~/shared/attachments"
import type { QueuedMessage } from "~/shared/protocol"

interface Row {
  id: string
  session_id: string
  text: string
  position: number
  created_at: number
  /** JSON: the message's attachments, ready for the model. Null without any. */
  attachments: string | null
  /** Its submission's idempotency key: delivered twice, it's submitted once. Null in rows from before; their id serves. */
  operation_id: string | null
  /** 1 while it's being delivered: it can't be edited, deleted, or sent again meanwhile. */
  sending: number
  [key: string]: SqlStorageValue
}

/** A queued message as it's delivered. */
export interface QueuedItem {
  readonly id: string
  readonly text: string
  readonly attachments: ChatAttachment[]
  readonly operationId: string
}

const item = (row: Row): QueuedItem => ({ id: row.id, text: row.text, attachments: parseAttachments(row.attachments), operationId: row.operation_id ?? row.id })

/**
 * Messages you sent while a chat was busy, waiting their turn. Dex keeps them (not Pi's inbox) so they can be
 * edited, reordered, deleted, or sent now as a steer until the chat takes them; one goes each time a run ends.
 * A chat you stopped holds its queue until you send something or pick a message to send.
 */
export class MessageQueue {
  constructor(private readonly sql: SqlStorage, { skipInit = false } = {}) {
    if (skipInit) return
    sql.exec(`CREATE TABLE IF NOT EXISTS dex_queue (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL, position REAL NOT NULL, created_at INTEGER NOT NULL)`)
    sql.exec(`CREATE INDEX IF NOT EXISTS dex_queue_session ON dex_queue (session_id, position)`)
    sql.exec(`CREATE TABLE IF NOT EXISTS dex_queue_holds (session_id TEXT PRIMARY KEY)`)
    const columns = sql.exec<{ name: string }>(`PRAGMA table_info(dex_queue)`).toArray().map((column) => column.name)
    if (!columns.includes("attachments")) sql.exec(`ALTER TABLE dex_queue ADD COLUMN attachments TEXT`)
    if (!columns.includes("operation_id")) sql.exec(`ALTER TABLE dex_queue ADD COLUMN operation_id TEXT`)
    if (!columns.includes("sending")) sql.exec(`ALTER TABLE dex_queue ADD COLUMN sending INTEGER NOT NULL DEFAULT 0`)
  }

  list(sessionId: string): QueuedMessage[] {
    return this.sql
      .exec<Pick<Row, "id" | "text" | "created_at" | "attachments">>(
        `SELECT id, text, created_at, attachments FROM dex_queue WHERE session_id = ? ORDER BY position, created_at`,
        sessionId
      )
      .toArray()
      .map((row) => {
        const files = row.attachments ? parseAttachments(row.attachments).map(({ name, mimeType }) => ({ name, mimeType })) : []
        return { id: row.id, text: row.text, createdAt: row.created_at, ...(files.length > 0 && { attachments: files }) }
      })
  }

  /** Chats with messages waiting. */
  sessions(): string[] {
    return this.sql
      .exec<{ session_id: string }>(`SELECT DISTINCT session_id FROM dex_queue`)
      .toArray()
      .map((row) => row.session_id)
  }

  add(sessionId: string, text: string, attachments: readonly ChatAttachment[] = [], operationId: string = crypto.randomUUID()) {
    const last = this.sql.exec<{ position: number | null }>(`SELECT MAX(position) AS position FROM dex_queue WHERE session_id = ?`, sessionId).one().position
    this.sql.exec(
      `INSERT INTO dex_queue (id, session_id, text, position, created_at, attachments, operation_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(), sessionId, text, (last ?? 0) + 1, Date.now(), attachments.length ? JSON.stringify(attachments) : null, operationId
    )
  }

  /** A message still waiting: one that's being sent can't be changed. */
  private find(sessionId: string, id: string) {
    const row = this.sql.exec<Row>(`SELECT * FROM dex_queue WHERE session_id = ? AND id = ?`, sessionId, id).toArray()[0]
    if (!row) throw new Error("That message was already sent or removed.")
    if (row.sending) throw new Error("That message is being sent.")
    return row
  }

  /** The last message still waiting, to add to. */
  lastWaiting(sessionId: string): QueuedItem | null {
    const row = this.sql
      .exec<Row>(`SELECT * FROM dex_queue WHERE session_id = ? ORDER BY position DESC, created_at DESC LIMIT 1`, sessionId)
      .toArray()[0]
    return row && !row.sending ? item(row) : null
  }

  /** Marks a waiting message as being sent and returns it; `sent` removes it, `unclaim` puts it back. */
  claim(sessionId: string, id: string): QueuedItem {
    const row = this.find(sessionId, id)
    this.sql.exec(`UPDATE dex_queue SET sending = 1 WHERE id = ?`, id)
    return item(row)
  }

  /**
   * Claims the next message in line. One left marked by a delivery the object didn't live to finish goes first, under
   * the same operation id, so if it did reach the chat it isn't sent twice.
   */
  claimNext(sessionId: string): QueuedItem | null {
    const row = this.sql
      .exec<Row>(`SELECT * FROM dex_queue WHERE session_id = ? ORDER BY sending DESC, position, created_at LIMIT 1`, sessionId)
      .toArray()[0]
    if (!row) return null
    if (!row.sending) this.sql.exec(`UPDATE dex_queue SET sending = 1 WHERE id = ?`, row.id)
    return item(row)
  }

  /** Delivery failed: the message waits again, as it was. */
  unclaim(sessionId: string, id: string) {
    this.sql.exec(`UPDATE dex_queue SET sending = 0 WHERE session_id = ? AND id = ?`, sessionId, id)
  }

  /** Adds `update` to the last message still waiting if it starts with `prefix` (a burst of updates is one message). */
  joinLast(sessionId: string, prefix: string, separator: string, update: string): boolean {
    const last = this.lastWaiting(sessionId)
    if (!last?.text.startsWith(prefix)) return false
    this.edit(sessionId, last.id, `${last.text}${separator}${update}`)
    return true
  }

  edit(sessionId: string, id: string, text: string) {
    this.find(sessionId, id)
    this.sql.exec(`UPDATE dex_queue SET text = ? WHERE id = ?`, text, id)
  }

  /** Removes a message: one that was delivered, or every one at once (a voice call's barge-in). */
  remove(sessionId: string, id: string) {
    this.sql.exec(`DELETE FROM dex_queue WHERE session_id = ? AND id = ?`, sessionId, id)
  }

  /** Takes a message out of the queue (to send it, or to delete it) and returns it. */
  take(sessionId: string, id: string): { text: string; attachments: ChatAttachment[] } {
    const row = this.find(sessionId, id)
    this.sql.exec(`DELETE FROM dex_queue WHERE id = ?`, id)
    return { text: row.text, attachments: parseAttachments(row.attachments) }
  }

  has(sessionId: string): boolean {
    return this.sql.exec(`SELECT 1 FROM dex_queue WHERE session_id = ? LIMIT 1`, sessionId).toArray().length > 0
  }


  /** Moves a message to `index` in the line (0 is next). */
  move(sessionId: string, id: string, index: number) {
    const ids = this.sql
      .exec<{ id: string }>(`SELECT id FROM dex_queue WHERE session_id = ? ORDER BY position, created_at`, sessionId)
      .toArray()
      .map((row) => row.id)
    const from = ids.indexOf(id)
    if (from === -1) throw new Error("That message was already sent or removed.")
    const target = Math.max(0, Math.min(index, ids.length - 1))
    if (from === target) return
    ids.splice(from, 1)
    ids.splice(target, 0, id)
    // Only rewrite rows whose ordinal position can have shifted (the full list keeps 1..N monotonic).
    for (let position = 0; position < ids.length; position++) {
      this.sql.exec(`UPDATE dex_queue SET position = ? WHERE id = ?`, position + 1, ids[position]!)
    }
  }

  clear(sessionId: string) {
    this.sql.exec(`DELETE FROM dex_queue WHERE session_id = ?`, sessionId)
    this.release(sessionId)
  }

  hold(sessionId: string) {
    this.sql.exec(`INSERT OR IGNORE INTO dex_queue_holds (session_id) VALUES (?)`, sessionId)
  }

  release(sessionId: string) {
    this.sql.exec(`DELETE FROM dex_queue_holds WHERE session_id = ?`, sessionId)
  }

  held(sessionId: string) {
    return this.sql.exec(`SELECT 1 FROM dex_queue_holds WHERE session_id = ?`, sessionId).toArray().length > 0
  }
}

type Deliver = (message: QueuedItem) => Promise<void>

/** Sends the next message in line: claimed while it's delivered, removed once it went, back in line if it failed. */
export async function sendNext(queue: MessageQueue, sessionId: string, deliver: Deliver): Promise<boolean> {
  const next = queue.claimNext(sessionId)
  if (next === null) return false
  await sendClaimed(queue, sessionId, next, deliver)
  return true
}

/** Sends one waiting message now (Send now); refused while it's already being sent. */
export async function sendQueued(queue: MessageQueue, sessionId: string, id: string, deliver: Deliver) {
  await sendClaimed(queue, sessionId, queue.claim(sessionId, id), deliver)
}

async function sendClaimed(queue: MessageQueue, sessionId: string, message: QueuedItem, deliver: Deliver) {
  try {
    await deliver(message)
  } catch (error) {
    queue.unclaim(sessionId, message.id)
    throw error
  }
  queue.remove(sessionId, message.id)
}

const parseAttachments = (json: string | null): ChatAttachment[] => {
  if (!json) return []
  try {
    return JSON.parse(json) as ChatAttachment[]
  } catch {
    return []
  }
}
