// Model test: chat and account secrets cache their decrypted values, and a save can land
// while a load is still decrypting. After every round, what the caches serve must match
// a fresh read of storage. Run with `npm run test:tear`.
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { AccountSecrets, SecretVault } from "../src/agent/secrets.ts"
import { sqlStorage } from "./support/sql.ts"

const CHAT = "chat-1"

type Act =
  | { op: "store"; name: "a" | "b"; value: string; ticks: number }
  | { op: "fill"; name: "a" | "b"; ticks: number }
  | { op: "save"; name: "A" | "B"; value: string; ticks: number }
  | { op: "remove"; name: "A" | "B" }
  | { op: "env"; ticks: number }
  | { op: "run"; ticks: number }

interface Snap {
  /** What each cache holds right now (null: nothing cached), next to a fresh read of storage. */
  chat: Record<string, string> | null
  chatStored: Record<string, string>
  account: Record<string, string> | null
  accountStored: Record<string, string>
}

/** The caches as they are. Loading them here would refill them before every round and hide the race. */
const cached = (app: App) => ({
  chat: (app.vault as unknown as { loaded: Map<string, Map<string, string>> }).loaded.get(CHAT) ?? null,
  account: (app.account as unknown as { cache: Map<string, string> | null }).cache,
})

function open() {
  const sql = sqlStorage()
  sql.exec(`CREATE TABLE dex_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  // Encryption takes as many event-loop turns as the action asked for, so tear can line a
  // save up against a load that started before it.
  const app = { delay: 0 } as { delay: number; vault: SecretVault; account: AccountSecrets; fresh: () => { vault: SecretVault; account: AccountSecrets } }
  const wait = async () => {
    for (let turn = app.delay; turn > 0; turn--) await Promise.resolve()
  }
  const store = {
    sql,
    encrypt: async (value: string) => (await wait(), `sealed:${value}`),
    decrypt: async (sealed: string) => (await wait(), sealed.slice("sealed:".length)),
    publish: () => undefined,
  }
  app.vault = new SecretVault(store)
  app.account = new AccountSecrets(store)
  app.fresh = () => ({ vault: new SecretVault(store), account: new AccountSecrets(store) })
  return app
}

type App = ReturnType<typeof open>

const secrets = host<App, Act, unknown, Snap>({
  open,
  act: async (app, action) => {
    if ("ticks" in action) app.delay = action.ticks
    switch (action.op) {
      case "store":
        return app.vault.store(CHAT, action.name, action.value)
      case "fill":
        return app.vault.fill(CHAT, `{{secret:${action.name}}}`).catch((error: Error) => error.message)
      case "save":
        return app.account.save(action.name, action.value)
      case "remove":
        return app.account.remove(action.name)
      case "env":
        return app.account.envFile()
      case "run": {
        // A tool run: load both, then mask output that prints every value stored by the time it's printed.
        await Promise.all([app.vault.prepare(CHAT), app.account.load()])
        for (let turn = action.ticks; turn > 0; turn--) await Promise.resolve()
        const fresh = app.fresh()
        const values = [...(await fresh.vault.prepare(CHAT)).values(), ...(await fresh.account.load()).values()]
        return { values, masked: app.account.mask(app.vault.mask(CHAT, values.join(" "))) }
      }
    }
  },
  observe: async (app) => {
    const now = cached(app)
    app.delay = 0
    const fresh = app.fresh()
    return {
      chat: now.chat && Object.fromEntries(now.chat),
      chatStored: Object.fromEntries(await fresh.vault.prepare(CHAT)),
      account: now.account && Object.fromEntries(now.account),
      accountStored: Object.fromEntries(await fresh.account.load()),
    }
  },
})

export default test<Act, undefined, { secrets: typeof secrets }>({
  id: "secret-caches",
  maxSteps: 10,
  concurrency: 2,
  hosts: { secrets },
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = []
    for (const ticks of [0, 1, 3]) {
      for (const name of ["a", "b"] as const) {
        out.push(choice<Act>({ op: "store", name, value: `${name}-value-${ticks}`, ticks }))
        out.push(choice<Act>({ op: "fill", name, ticks }))
      }
      for (const name of ["A", "B"] as const) out.push(choice<Act>({ op: "save", name, value: `${name}-value-${ticks}`, ticks }))
      out.push(choice<Act>({ op: "env", ticks }), choice<Act>({ op: "run", ticks }))
    }
    out.push(choice<Act>({ op: "remove", name: "A" }), choice<Act>({ op: "remove", name: "B" }))
    return out
  },
  act(w, action) {
    w.hosts.secrets.send(action)
  },
  reply(_w, sent, reply) {
    if ((sent.action as Act).op !== "run") return
    const { values, masked } = reply as { values: string[]; masked: string }
    for (const value of values) assert(!masked.includes(value), "tool-output-masks-every-secret", `${value} printed unmasked: ${masked}`)
  },
  check(w) {
    const snap = w.snapshots.secrets
    if (snap.chat) expect(snap.chat, "chat-secrets-cache-matches-storage").toEqual(snap.chatStored)
    if (snap.account) expect(snap.account, "account-secrets-cache-matches-storage").toEqual(snap.accountStored)
  },
})
