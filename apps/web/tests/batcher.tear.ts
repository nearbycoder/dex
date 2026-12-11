// Model test: the transcript's event batching (src/client/lib/batcher.ts, used by useTranscript). Events stream in while
// the tab is shown and hidden; the test runs animation frames only while it's shown (a hidden tab runs none, which
// left a background voice call silent and the buffer growing) and timers whenever it likes. Every event reaches the
// transcript once, in order, and none waits past a frame or a timer. Run with `npm run test:tear`.
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { Batcher, type BatchClock } from "../src/client/lib/batcher.ts"

type Act =
  | { op: "events"; count: number }
  | { op: "hide" }
  | { op: "show" }
  | { op: "frame" }
  | { op: "timers" }
  | { op: "message" }

interface Snap {
  hidden: boolean
  sent: number
  delivered: number[]
  waiting: number
  frames: number
  timers: number
}

function open() {
  const frames = new Map<number, () => void>()
  const timers = new Map<number, () => void>()
  let next = 1
  const app = {
    hidden: false,
    sent: 0,
    delivered: [] as number[],
    frames,
    timers,
    batcher: null as unknown as Batcher<number>,
    /** As useTranscript's visibilitychange listener does. */
    setHidden(hidden: boolean) {
      if (app.hidden === hidden) return
      app.hidden = hidden
      app.batcher.flush()
    },
  }
  const clock: BatchClock = {
    frame: (run) => (frames.set(next, run), next++),
    cancelFrame: (handle) => void frames.delete(handle as number),
    timer: (run) => (timers.set(next, run), next++),
    cancelTimer: (handle) => void timers.delete(handle as number),
    hidden: () => app.hidden,
  }
  app.batcher = new Batcher<number>((batch) => void app.delivered.push(...batch), clock, 50)
  return app
}

type App = ReturnType<typeof open>

const runAll = (scheduled: Map<number, () => void>) => {
  const due = [...scheduled.values()]
  scheduled.clear()
  for (const run of due) run()
  return due.length
}

const transcript = host<App, Act, string, Snap>({
  open,
  act: (app, action) => {
    switch (action.op) {
      case "events": {
        const batch = Array.from({ length: action.count }, () => ++app.sent)
        app.batcher.push(batch)
        return `sent ${batch.length}`
      }
      case "hide":
        app.setHidden(true)
        return "hidden"
      case "show":
        app.setHidden(false)
        return "shown"
      case "frame":
        // Browsers don't run animation frames in a hidden tab.
        return app.hidden ? "no frames while hidden" : `ran ${runAll(app.frames)}`
      case "timers":
        return `ran ${runAll(app.timers)}`
      case "message":
        // Another kind of message (a snapshot, the queue): what's waiting goes first.
        app.batcher.flush()
        return "flushed"
    }
  },
  observe: (app) => ({
    hidden: app.hidden,
    sent: app.sent,
    delivered: [...app.delivered],
    waiting: app.batcher.waiting,
    frames: app.frames.size,
    timers: app.timers.size,
  }),
})

export default test<Act, { last: Act["op"] | null }, { transcript: typeof transcript }>({
  id: "transcript-event-batching",
  maxSteps: 16,
  hosts: { transcript },
  state: () => ({ last: null }),
  choices(w): Choice<Act>[] {
    // The page hears visibilitychange only when it changes.
    const hidden = w.snapshots.transcript?.hidden ?? false
    return [
      choice<Act>({ op: "events", count: 1 }, 2),
      choice<Act>({ op: "events", count: 3 }, 2),
      choice<Act>(hidden ? { op: "show" } : { op: "hide" }),
      choice<Act>({ op: "frame" }, 2),
      choice<Act>({ op: "timers" }, 2),
      choice<Act>({ op: "message" }),
    ]
  },
  act(w, action) {
    w.state.last = action.op
    w.hosts.transcript.send(action)
  },
  check(w) {
    const snap = w.snapshots.transcript
    expect(snap.delivered, "every-event-once-in-order").toEqual(Array.from({ length: snap.delivered.length }, (_, i) => i + 1))
    expect(snap.delivered.length + snap.waiting, "nothing-lost").toEqual(snap.sent)
    // Whatever is waiting has a flush coming that will run: a timer in a hidden tab, a frame (or timer) in a shown one.
    if (snap.waiting > 0) {
      assert(snap.hidden ? snap.timers > 0 : snap.frames > 0 || snap.timers > 0, "waiting-events-have-a-flush-coming", JSON.stringify(snap))
    }
    // After the tab is shown or hidden, another message, a frame in a shown tab, or the timers in a hidden one, nothing waits.
    const last = w.state.last
    const flushed = last === "hide" || last === "show" || last === "message" || (last === "frame" && !snap.hidden) || (last === "timers" && snap.hidden)
    if (flushed) expect(snap.waiting, "nothing-waits-past-a-flush").toEqual(0)
  },
})
