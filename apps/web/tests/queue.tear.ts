// Model test: a chat's queued messages while it's busy. You edit, delete, reorder and "Send now" them while the queue
// delivers one (which takes a few event-loop turns), and finished threads join their updates to the last one waiting.
// After every round, each message is exactly one of: waiting with its latest text, delivered with its latest text, or
// deleted and never delivered. Run with `npm run test:tear`.
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { MessageQueue, sendNext, sendQueued, type QueuedItem } from "../src/agent/queue.ts"
import { sqlStorage } from "./support/sql.ts"

const CHAT = "chat-1"
const PREFIX = "[update] "
const SEPARATOR = "\n"

type Act =
  | { op: "send"; text: string }
  | { op: "update"; text: string }
  | { op: "edit"; nth: number; text: string }
  | { op: "remove"; nth: number }
  | { op: "move"; nth: number; to: number }
  | { op: "drain"; ticks: number; fail: boolean }
  | { op: "now"; nth: number; ticks: number; fail: boolean }

interface App {
  queue: MessageQueue
  /** What pi took, by operation id (a second submission of one id is the same submission). */
  pi: Map<string, string>
  /** Each message's text as it should be sent: what was queued, with every accepted edit and joined update. */
  latest: Map<string, string>
  deleted: Set<string>
  /** Problems seen as they happened. */
  faults: string[]
}

interface Snap {
  faults: string[]
  misplaced: string[]
}

function open(): App {
  return { queue: new MessageQueue(sqlStorage()), pi: new Map(), latest: new Map(), deleted: new Set(), faults: [] }
}

const waiting = (app: App) => app.queue.list(CHAT)

/** pi, after `ticks` event-loop turns: takes the message, unless the delivery fails first. */
const deliverer = (app: App, ticks: number, fail: boolean) => async (message: QueuedItem) => {
  for (let turn = ticks; turn > 0; turn--) await new Promise((resolve) => setImmediate(resolve))
  if (fail) throw new Error("the chat couldn't take it")
  if (app.deleted.has(message.operationId)) app.faults.push(`${message.operationId} was delivered after it was deleted`)
  const earlier = app.pi.get(message.operationId)
  if (earlier !== undefined && earlier !== message.text) app.faults.push(`${message.operationId} was sent as ${JSON.stringify(earlier)}, then again as ${JSON.stringify(message.text)}`)
  if (earlier === undefined) app.pi.set(message.operationId, message.text)
}

/** The operation id of the queue's `nth` message (as the app lists them), with its row id. */
function nthItem(app: App, nth: number): { id: string; operationId: string } | null {
  const listed = waiting(app)
  const row = listed[nth % Math.max(1, listed.length)]
  if (!row) return null
  const rows = (app.queue as unknown as { sql: SqlStorage }).sql
    .exec<{ id: string; operation_id: string | null }>(`SELECT id, operation_id FROM dex_queue WHERE id = ?`, row.id)
    .toArray()[0]
  return rows ? { id: rows.id, operationId: rows.operation_id ?? rows.id } : null
}

const queueHost = host<App, Act, unknown, Snap>({
  open,
  act: async (app, action) => {
    const refused = (error: unknown) => (error instanceof Error ? error.message : String(error))
    switch (action.op) {
      case "send": {
        const operationId = crypto.randomUUID()
        app.queue.add(CHAT, action.text, [], operationId)
        app.latest.set(operationId, action.text)
        return null
      }
      case "update": {
        // As tellChat does: joined to the last update still waiting, or queued as its own message.
        const last = app.queue.lastWaiting(CHAT)
        if (app.queue.joinLast(CHAT, PREFIX, SEPARATOR, action.text)) {
          app.latest.set(last!.operationId, `${last!.text}${SEPARATOR}${action.text}`)
          return "joined"
        }
        const operationId = crypto.randomUUID()
        app.queue.add(CHAT, `${PREFIX}${action.text}`, [], operationId)
        app.latest.set(operationId, `${PREFIX}${action.text}`)
        return "queued"
      }
      case "edit": {
        const target = nthItem(app, action.nth)
        if (!target) return null
        try {
          app.queue.edit(CHAT, target.id, action.text)
          app.latest.set(target.operationId, action.text)
          return "edited"
        } catch (error) {
          return refused(error)
        }
      }
      case "remove": {
        const target = nthItem(app, action.nth)
        if (!target) return null
        try {
          app.queue.take(CHAT, target.id)
          app.deleted.add(target.operationId)
          if (app.pi.has(target.operationId)) app.faults.push(`${target.operationId} was deleted after it was delivered`)
          return "removed"
        } catch (error) {
          return refused(error)
        }
      }
      case "move": {
        const target = nthItem(app, action.nth)
        if (!target) return null
        try {
          app.queue.move(CHAT, target.id, action.to)
          return "moved"
        } catch (error) {
          return refused(error)
        }
      }
      case "drain":
        return sendNext(app.queue, CHAT, deliverer(app, action.ticks, action.fail)).catch(refused)
      case "now": {
        const target = nthItem(app, action.nth)
        if (!target) return null
        return sendQueued(app.queue, CHAT, target.id, deliverer(app, action.ticks, action.fail)).catch(refused)
      }
    }
  },
  observe: async (app) => {
    const sql = (app.queue as unknown as { sql: SqlStorage }).sql
    const rows = sql.exec<{ operation_id: string; text: string }>(`SELECT operation_id, text FROM dex_queue`).toArray()
    const queued = new Map(rows.map((row) => [row.operation_id, row.text]))
    const misplaced: string[] = []
    for (const [operationId, text] of app.latest) {
      const where = [queued.has(operationId) && "queued", app.pi.has(operationId) && "delivered"].filter(Boolean)
      if (app.deleted.has(operationId)) {
        if (where.length) misplaced.push(`${operationId} was deleted but is ${where.join(" and ")}`)
        continue
      }
      if (where.length !== 1) misplaced.push(`${operationId} (${JSON.stringify(text)}) is ${where.join(" and ") || "nowhere"}`)
      const actual = queued.get(operationId) ?? app.pi.get(operationId)
      if (actual !== undefined && actual !== text) misplaced.push(`${operationId} is ${JSON.stringify(actual)}, not ${JSON.stringify(text)}`)
    }
    return { faults: [...app.faults], misplaced }
  }
})

export default test<Act, undefined, { queue: typeof queueHost }>({
  id: "message-queue",
  maxSteps: 12,
  concurrency: 2,
  hosts: { queue: queueHost },
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = []
    for (const text of ["a", "b"]) out.push(choice<Act>({ op: "send", text }), choice<Act>({ op: "update", text: `thread ${text} finished` }))
    for (const nth of [0, 1]) {
      out.push(choice<Act>({ op: "edit", nth, text: `edited ${nth}` }), choice<Act>({ op: "remove", nth }), choice<Act>({ op: "move", nth, to: 1 - nth }))
      for (const ticks of [0, 2]) out.push(choice<Act>({ op: "now", nth, ticks, fail: false }))
    }
    for (const ticks of [0, 1, 3]) out.push(choice<Act>({ op: "drain", ticks, fail: false }))
    out.push(choice<Act>({ op: "drain", ticks: 1, fail: true }), choice<Act>({ op: "now", nth: 0, ticks: 1, fail: true }))
    return out
  },
  act(w, action) {
    w.hosts.queue.send(action)
  },
  check(w) {
    const snap = w.snapshots.queue
    expect(snap.faults, "nothing-sent-twice-differently-or-after-deletion").toEqual([])
    expect(snap.misplaced, "every-message-waits-or-went-with-its-latest-text").toEqual([])
  }
})
