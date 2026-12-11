// Model test: the composer's Web Speech dictation. A fake SpeechRecognition (installed on globalThis, where the
// browser's would be) fires whatever the test picks, in any order the browser could: results, an error with any code,
// the end that follows, while the test also stops and cancels and runs the stop's grace timer. Once dictation says it
// ended, the microphone must be off and nothing more reported. Run with `npm run test:tear`.
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { type Dictation, type DictationTimers, startComposerDictation } from "../src/client/voice/call.ts"

const ERRORS = ["no-speech", "aborted", "network", "not-allowed", "service-not-allowed", "audio-capture", "language-not-supported"] as const

type Act =
  | { op: "result"; word: string; final: boolean }
  | { op: "error"; code: (typeof ERRORS)[number] }
  | { op: "end" }
  | { op: "refuse-start" }
  | { op: "stop" }
  | { op: "cancel" }
  | { op: "tick" }

interface Snap {
  /** The fake recognition: listening (the microphone on), ending (off, its end event still to come), or idle. */
  state: "idle" | "listening" | "stopping" | "ending"
  starts: number
  ends: number
  errors: string[]
  transcripts: string[]
  transcriptsAfterEnd: string[]
  stops: number
  resolved: string[]
  /** Since a stop: an end event reached recognition, or the grace timer had its chance. */
  stopRan: boolean
  cancelled: boolean
}

type Result = { 0: { transcript: string }; length: 1; isFinal: boolean }

/** Recognition as Chrome runs it: start throws unless idle, stop finishes up (results, then end), abort ends at once. */
function fakeRecognitionClass(made: unknown[]) {
  return class Fake {
    lang = ""
    continuous = false
    interimResults = false
    onresult: ((event: { resultIndex: number; results: Result[] }) => void) | null = null
    onerror: ((event: { error: string }) => void) | null = null
    onend: (() => void) | null = null
    onspeechstart: (() => void) | null = null
    state: Snap["state"] = "idle"
    results: Result[] = []
    /** A run (start to end) fails at most once. */
    failed = false
    starts = 0
    refuse = false
    constructor() {
      made.push(this)
    }
    start() {
      if (this.state !== "idle" || this.refuse) throw new Error("InvalidStateError: recognition has already started")
      this.state = "listening"
      this.results = []
      this.failed = false
      this.starts++
    }
    stop() {
      if (this.state === "listening") this.state = "stopping"
    }
    abort() {
      if (this.state !== "idle") this.state = "ending"
    }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() {
      return true
    }
  }
}
type FakeRecognition = InstanceType<ReturnType<typeof fakeRecognitionClass>>

function open() {
  const made: FakeRecognition[] = []
  const scope = globalThis as Record<string, unknown>
  const saved = { window: scope.window, SpeechRecognition: scope.SpeechRecognition }
  scope.window ??= globalThis
  scope.SpeechRecognition = fakeRecognitionClass(made)
  // Timers run only when the test says so (`tick`).
  const timers = new Map<number, () => void>()
  let nextTimer = 1
  const fakeTimers: DictationTimers = {
    set: (run) => (timers.set(nextTimer, run), nextTimer++),
    clear: (handle) => void timers.delete(handle as number),
  }
  const app = {
    made,
    timers,
    restore: () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete scope[key]
        else scope[key] = value
      }
    },
    ends: 0,
    errors: [] as string[],
    transcripts: [] as string[],
    transcriptsAfterEnd: [] as string[],
    stops: 0,
    resolved: [] as string[],
    stopRan: false,
    cancelled: false,
    session: null as Dictation | null,
  }
  app.session = startComposerDictation(
    {
      onTranscript: (text) => (app.ends > 0 ? app.transcriptsAfterEnd : app.transcripts).push(text),
      onError: (message) => void app.errors.push(message),
      onEnd: () => void app.ends++,
    },
    fakeTimers,
  )
  return app
}

type App = ReturnType<typeof open>
const recognition = (app: App) => app.made[0]!

const dictation = host<App, Act, string, Snap>({
  open,
  close: (app) => app.restore(),
  act: (app, action) => {
    const rec = recognition(app)
    switch (action.op) {
      case "result": {
        if (rec.state !== "listening" && rec.state !== "stopping") return "ignored"
        // Chrome replaces the last result while it's interim and adds one after a final.
        const last = rec.results.at(-1)
        const result: Result = { 0: { transcript: action.word }, length: 1, isFinal: action.final }
        if (last && !last.isFinal) rec.results[rec.results.length - 1] = result
        else rec.results.push(result)
        rec.onresult?.({ resultIndex: rec.results.length - 1, results: [...rec.results] })
        return "fired"
      }
      case "error":
        if (rec.state === "idle" || rec.failed) return "ignored"
        // An error means recognition failed: the microphone is off and its end event comes next.
        rec.state = "ending"
        rec.failed = true
        rec.onerror?.({ error: action.code })
        return "fired"
      case "end":
        if (rec.state === "idle") return "ignored"
        rec.state = "idle"
        if (app.stops > 0) app.stopRan = true
        rec.onend?.()
        return "fired"
      case "refuse-start":
        rec.refuse = true
        return "set"
      case "stop":
        app.stops++
        void app.session!.stop().then((text) => void app.resolved.push(text))
        return "called"
      case "cancel":
        app.cancelled = true
        app.session!.cancel()
        return "called"
      case "tick": {
        if (app.stops > 0) app.stopRan = true
        const due = [...app.timers.values()]
        app.timers.clear()
        for (const run of due) run()
        return `ran ${due.length}`
      }
    }
  },
  // Reads only: nothing here starts, stops or fires anything.
  observe: (app) => ({
    state: recognition(app).state,
    starts: recognition(app).starts,
    ends: app.ends,
    errors: [...app.errors],
    transcripts: [...app.transcripts],
    transcriptsAfterEnd: [...app.transcriptsAfterEnd],
    stops: app.stops,
    resolved: [...app.resolved],
    stopRan: app.stopRan,
    cancelled: app.cancelled,
  }),
})

export default test<Act, undefined, { dictation: typeof dictation }>({
  id: "composer-dictation",
  maxSteps: 14,
  hosts: { dictation },
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = []
    for (const word of ["hi", "there"]) {
      out.push(choice<Act>({ op: "result", word, final: false }, 2), choice<Act>({ op: "result", word, final: true }, 2))
    }
    for (const code of ERRORS) out.push(choice<Act>({ op: "error", code }))
    out.push(
      choice<Act>({ op: "end" }, 4),
      choice<Act>({ op: "refuse-start" }),
      choice<Act>({ op: "stop" }, 2),
      choice<Act>({ op: "cancel" }),
      choice<Act>({ op: "tick" }, 2),
    )
    return out
  },
  act(w, action) {
    w.hosts.dictation.send(action)
  },
  check(w) {
    const snap = w.snapshots.dictation
    assert(snap.ends <= 1, "on-end-at-most-once", `onEnd called ${snap.ends} times`)
    if (snap.ends > 0) {
      assert(snap.state !== "listening" && snap.state !== "stopping", "mic-off-after-end", `recognition is ${snap.state} after onEnd`)
      expect(snap.resolved.length, "every-stop-resolves-once-ended").toEqual(snap.stops)
      for (const text of snap.resolved) expect(text, "stop-resolves-with-what-was-heard").toEqual(snap.transcripts.at(-1) ?? "")
    }
    expect(snap.transcriptsAfterEnd, "no-transcript-after-end").toEqual([])
    assert(snap.errors.length <= 1, "on-error-at-most-once", `onError called ${snap.errors.length} times: ${snap.errors.join(" | ")}`)
    if (snap.cancelled) expect(snap.ends, "cancel-ends-dictation").toEqual(1)
    if (snap.stopRan) expect(snap.ends, "stop-ends-dictation").toEqual(1)
  },
})
