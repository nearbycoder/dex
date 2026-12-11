// Model test: one chat's VM, started by several callers at once (tool calls, the Machine page), some of whom stop
// waiting, while it's also made as a copy of another VM or deleted. boat is a fake whose create request makes the VM a
// turn before its answer comes back. After every round: every VM boat runs is one Dex knows about, there's never more
// than one, and a delete leaves none behind. A caller only fails for its own reasons, and a copy is a copy.
// Run with `npm run test:tear`.
import { Effect } from "effect"
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { BoatClient, BoatError, type Sandbox } from "../src/agent/boat.ts"
import { migrateVmTables, VmManager, type VmHost } from "../src/agent/vm.ts"
import { sqlStorage } from "./support/sql.ts"

const KEY = "chat-1"
const COPY = { of: 2, snapshot: "saved-disk", provisioned: false }

type Act = { op: "start"; after: number; stopAfter: number | null } | { op: "copy"; after: number } | { op: "delete"; after: number; forget: boolean }

interface FakeSandbox {
  state: string
  from: string | undefined
  removed: boolean
}

interface App {
  vm: VmManager
  sql: SqlStorage
  sandboxes: Map<string, FakeSandbox>
  /** Order of events: when the last start was asked for, and when the last delete finished. */
  clock: number
  startedAt: number
  deletedAt: number
  callers: number
  faults: string[]
}

interface Snap {
  faults: string[]
  orphans: string[]
  extra: string[]
  undeleted: string[]
}

/** Lets `n` turns of the event loop go by. */
const turns = (n: number) =>
  new Promise<void>((resolve) => {
    let left = n
    const next = () => (left-- <= 0 ? resolve() : setImmediate(next))
    next()
  })

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const notFound = () => new BoatError({ code: "not_found", status: 404, message: "No such sandbox", retryable: false })
const unused = () => Effect.die(new Error("not used in this test"))

function fakeBoat(sandboxes: Map<string, FakeSandbox>): BoatClient["Service"] {
  const made = new Map<string, string>()
  let next = 1
  const look = (id: string) => {
    const sandbox = sandboxes.get(id)
    return sandbox && !sandbox.removed ? Effect.succeed(sandbox) : Effect.fail(notFound())
  }
  return {
    // The request arrives and boat makes the VM (or finds the one this key made); the answer comes a turn later.
    create: ({ idempotencyKey, from }) =>
      Effect.promise(async () => {
        await turns(1)
        let id = made.get(idempotencyKey)
        if (!id) {
          id = `vm-${next++}`
          made.set(idempotencyKey, id)
          sandboxes.set(id, { state: "provisioning", from, removed: false })
        }
        await turns(1)
        return { id, state: "provisioning" } satisfies Sandbox
      }),
    // A VM is up by the first time anyone looks.
    get: (id) =>
      Effect.promise(() => turns(1)).pipe(
        Effect.andThen(() => look(id)),
        Effect.map((sandbox) => {
          sandbox.state = "running"
          return { id, state: sandbox.state, type: "small" } satisfies Sandbox
        })
      ),
    remove: (id) =>
      Effect.promise(() => turns(1)).pipe(
        Effect.andThen(() => look(id)),
        Effect.map((sandbox) => {
          sandbox.removed = true
        })
      ),
    extend: (id) => look(id).pipe(Effect.map((sandbox) => ({ id, state: sandbox.state }) satisfies Sandbox)),
    resume: unused,
    stop: unused,
    exec: unused,
    spawn: unused,
    readFile: unused,
    writeFile: unused,
    hostPort: unused,
    namedSnapshot: unused,
    saveNamedSnapshot: unused,
    deleteNamedSnapshot: unused,
    desktop: unused
  }
}

function open(): App {
  const sql = sqlStorage()
  migrateVmTables(sql)
  const sandboxes = new Map<string, FakeSandbox>()
  const boat = fakeBoat(sandboxes)
  const vmHost: VmHost = {
    sql,
    run: (effect, signal) => Effect.runPromise(Effect.provideService(effect, BoatClient, boat), { signal }),
    configured: () => true,
    mask: (_key, text) => text,
    settings: () => ({ size: "small", minutes: 10 }),
    publish: () => {},
    broadcast: () => {},
    scheduleIdleCheck: () => {},
    runStarted: () => {},
    runEnded: () => {},
    // Setup takes a turn, and stops if the start does.
    provision: async (_key, setup) => {
      await turns(1)
      if (setup.signal?.aborted) throw setup.signal.reason
    },
    makeRoom: async () => false
  }
  return { vm: new VmManager(vmHost, KEY), sql, sandboxes, clock: 0, startedAt: 0, deletedAt: 0, callers: 0, faults: [] }
}

const recorded = (app: App) => app.sql.exec<{ sandbox_id: string | null }>(`SELECT sandbox_id FROM dex_vms WHERE vm_key = ?`, KEY).toArray()[0]?.sandbox_id ?? null
const running = (app: App) => [...app.sandboxes].filter(([, sandbox]) => !sandbox.removed).map(([id]) => id)

/** Why a caller who didn't stop may fail: the VM was deleted under it, or (a copy) it was already starting. */
const fair = (reason: string, copy: boolean) =>
  /^(The VM was deleted\.|This VM is being deleted\.)$/.test(reason) || (copy && reason.startsWith("This VM is already starting"))

async function start(app: App, after: number, stopAfter: number | null) {
  await turns(after)
  const caller = ++app.callers
  app.startedAt = ++app.clock
  const controller = new AbortController()
  if (stopAfter !== null) void turns(stopAfter).then(() => controller.abort(new Error(`caller ${caller} stopped`)))
  try {
    const sandbox = await app.vm.ensureRunning(undefined, controller.signal)
    if (app.sandboxes.get(sandbox.id)?.removed !== false || recorded(app) !== sandbox.id) app.faults.push(`caller ${caller} got ${sandbox.id}, which isn't this chat's running VM`)
    return "running"
  } catch (error) {
    const reason = message(error)
    if (!controller.signal.aborted && !fair(reason, false)) app.faults.push(`caller ${caller} failed (${reason}) though it never stopped`)
    return reason
  }
}

async function copy(app: App, after: number) {
  await turns(after)
  app.startedAt = ++app.clock
  const existed = recorded(app)
  try {
    const sandbox = await app.vm.ensureRunning(undefined, undefined, COPY)
    if (sandbox.id !== existed && app.sandboxes.get(sandbox.id)?.from !== COPY.snapshot) app.faults.push(`asked for a copy, got ${sandbox.id}, made from ${app.sandboxes.get(sandbox.id)?.from ?? "the base image"}`)
    return "running"
  } catch (error) {
    if (!fair(message(error), true)) app.faults.push(`the copy failed: ${message(error)}`)
    return message(error)
  }
}

async function remove(app: App, after: number, forget: boolean) {
  await turns(after)
  try {
    await app.vm.destroy("user", { forget })
    app.deletedAt = ++app.clock
    return "deleted"
  } catch (error) {
    app.faults.push(`deleting failed: ${message(error)}`)
    return message(error)
  }
}

const vmHost = host<App, Act, unknown, Snap>({
  open,
  act: (app, action) => {
    switch (action.op) {
      case "start":
        return start(app, action.after, action.stopAfter)
      case "copy":
        return copy(app, action.after)
      case "delete":
        return remove(app, action.after, action.forget)
    }
  },
  observe: (app) => {
    const live = running(app)
    const known = recorded(app)
    return {
      faults: [...app.faults],
      orphans: live.filter((id) => id !== known).map((id) => `${id} runs on boat, but Dex has ${known ?? "no VM"} for this chat`),
      extra: live.length > 1 ? [`${live.length} VMs run for one chat: ${live.join(", ")}`] : [],
      undeleted: app.deletedAt > app.startedAt && (live.length > 0 || known) ? [`deleted, but ${live.join(", ") || known} is still there`] : []
    }
  }
})

export default test<Act, undefined, { vm: typeof vmHost }>({
  id: "vm-start",
  maxSteps: 10,
  concurrency: 2,
  hosts: { vm: vmHost },
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = []
    for (const after of [0, 2]) {
      for (const stopAfter of [null, 0, 1, 2, 4]) out.push(choice<Act>({ op: "start", after, stopAfter }))
      out.push(choice<Act>({ op: "copy", after }), choice<Act>({ op: "delete", after, forget: false }), choice<Act>({ op: "delete", after, forget: true }))
    }
    return out
  },
  act(w, action) {
    w.hosts.vm.send(action)
  },
  check(w) {
    const snap = w.snapshots.vm
    expect(snap.faults, "callers-fail-only-for-their-own-reasons-and-copies-are-copies").toEqual([])
    expect(snap.orphans, "every-running-vm-is-known").toEqual([])
    expect(snap.extra, "one-vm-per-chat").toEqual([])
    expect(snap.undeleted, "a-delete-leaves-nothing").toEqual([])
  }
})
