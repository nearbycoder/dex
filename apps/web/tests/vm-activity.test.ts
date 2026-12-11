// The Machine page's activity log: a history load (or several: a reconnect loads again) races the agent's live
// broadcasts. Whatever the interleaving, and whether each load succeeds, the log ends with every entry the page could
// know about once, oldest first, each as the agent last said. Run with `npm run test:unit`.
import assert from "node:assert/strict"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { applyVmUpdate, mergeVmHistory, type VmActivityUpdate } from "../src/client/lib/vm-activity-log.ts"
import type { VmActivity } from "../src/shared/protocol.ts"

const entry = (id: number, status: VmActivity["status"], output = ""): VmActivity => ({
  id,
  at: id,
  actor: "agent",
  kind: "exec",
  title: `command ${id}`,
  status,
  exitCode: status === "running" ? null : 0,
  output,
})

/** The agent: entries in id order, and what it broadcasts. Like dex_vm_activity, it keeps a running entry's output only when it finishes. */
function agent(existing: number, ops: ReadonlyArray<readonly [number, number]>) {
  const saved = new Map<number, VmActivity>()
  for (let id = 1; id <= existing; id++) saved.set(id, entry(id, "done", `old output ${id}`))
  /** Everything each entry started here has printed, as the agent broadcast it. */
  const printed = new Map<number, string>()
  const broadcasts: VmActivityUpdate[] = []
  /** The saved entries before each broadcast (index i: before broadcast i). */
  const states: VmActivity[][] = []
  let next = existing + 1
  for (const [kind, pick] of ops) {
    states.push([...saved.values()])
    const running = [...saved.values()].filter((item) => item.status === "running")
    const target = running[pick % Math.max(1, running.length)]
    if (kind === 0 || !target) {
      const started = entry(next++, "running")
      saved.set(started.id, started)
      printed.set(started.id, "")
      broadcasts.push({ type: "activity", activity: started })
    } else if (kind === 1) {
      const data = `${target.id}.${printed.get(target.id)!.length};`
      printed.set(target.id, printed.get(target.id)! + data)
      broadcasts.push({ type: "output", id: target.id, data })
    } else {
      const finished = entry(target.id, kind === 2 ? "done" : "error", `${printed.get(target.id)}[exit]`)
      saved.set(target.id, finished)
      broadcasts.push({ type: "activity", activity: finished })
    }
  }
  states.push([...saved.values()])
  return { saved, printed, broadcasts, states, existing }
}

/** A history load: sent at `start`, answered from the agent's state at `query`, its reply reaching the page at `reply`. */
type Load = { start: number; query: number; reply: number; ok: boolean }

/**
 * The page as useVmActivity runs it: live updates change what's shown at once (useCachedFetch's `mutate`) and go to
 * every load under way; a load's reply, if it's still the latest load (useCachedFetch's `seq`), replaces what's shown
 * with mergeVmHistory's result. A failed load changes nothing.
 */
function page(broadcasts: VmActivityUpdate[], history: (at: number) => VmActivity[], loads: Load[]) {
  let shown: VmActivity[] = []
  let seq = 0
  const pending: Array<Load & { seq: number; before: VmActivity[]; during: VmActivityUpdate[] }> = []
  const applied: Load[] = []
  for (let at = 0; at <= broadcasts.length; at++) {
    for (const load of loads.filter((each) => each.start === at)) pending.push({ ...load, seq: ++seq, before: shown, during: [] })
    for (const load of pending.filter((each) => each.reply === at)) {
      pending.splice(pending.indexOf(load), 1)
      if (load.ok && load.seq === seq) {
        shown = mergeVmHistory(history(load.query), load.before, load.during)
        applied.push(load)
      }
    }
    const update = broadcasts[at]
    if (!update) continue
    for (const load of pending) load.during.push(update)
    shown = applyVmUpdate(shown, update)
  }
  return { shown, applied }
}

const op = gen.tuple(gen.int({ min: 0, max: 3 }), gen.int({ min: 0, max: 3 }))
const moment = gen.tuple(gen.int({ min: 0, max: 14 }), gen.int({ min: 0, max: 14 }), gen.int({ min: 0, max: 14 }), gen.bool())

propTest(
  "vm activity: history loads racing live updates end with every entry once, in id order, as last said",
  property(
    gen.int({ min: 0, max: 5 }),
    gen.array(op, { maxLength: 14 }),
    gen.int({ min: 1, max: 6 }),
    moment,
    gen.array(moment, { maxLength: 2 }),
    (existing, ops, limit, first, reconnects, cx) => {
      const server = agent(existing, ops)
      const n = server.broadcasts.length
      // The agent's reply: its newest `limit` entries, oldest first (DexAgent.vmActivity).
      const history = (at: number) => server.states[at]!.slice(-limit)
      const toLoad = ([a, b, c, ok]: readonly [number, number, number, boolean], start?: number): Load => {
        const [s, q, r] = start === undefined ? [a, b, c].map((x) => Math.min(x, n)).sort((x, y) => x - y) : [start, ...[b, c].map((x) => Math.min(Math.max(x, start), n)).sort((x, y) => x - y)]
        return { start: s!, query: q!, reply: r!, ok }
      }
      // The page loads as it opens, before any broadcast reaches it; reconnects load again later.
      const loads = [toLoad(first, 0), ...reconnects.map((each) => toLoad(each))]
      const { shown, applied } = page(server.broadcasts, history, loads)
      cx.collect(applied.length ? `${applied.length} load(s) applied` : "no load applied")
      cx.collect(loads.some((load) => load.reply > load.start) ? "updates during a load" : "loads answered at once")

      const ids = shown.map((item) => item.id)
      assert.deepEqual(ids, [...new Set(ids)].sort((a, b) => a - b), "entries are unique and in id order")
      // What the page could know: every entry started while it watched, and the older ones an applied history held.
      const known = new Set<number>(server.printed.keys())
      for (const load of applied) for (const item of history(load.query)) known.add(item.id)
      const expected = [...server.saved.values()]
        .filter((item) => known.has(item.id))
        .map((item) => (item.status === "running" ? { ...item, output: server.printed.get(item.id)! } : item))
      assert.deepEqual(shown, expected, "every entry the page could know, once, as the agent last said (running ones with all they printed)")
    },
  ),
)

propTest(
  "vm activity: a live update for a known entry replaces it in place, and a new one goes in by id",
  property(gen.array(gen.int({ min: 1, max: 8 }), { maxLength: 8 }), gen.int({ min: 1, max: 9 }), (ids, id) => {
    const list = [...new Set(ids)].sort((a, b) => a - b).map((each) => entry(each, "done"))
    const after = applyVmUpdate(list, { type: "activity", activity: entry(id, "running") })
    assert.deepEqual(after.map((item) => item.id), [...new Set([...list.map((item) => item.id), id])].sort((a, b) => a - b))
    assert.equal(after.find((item) => item.id === id)?.status, "running")
  }),
)
