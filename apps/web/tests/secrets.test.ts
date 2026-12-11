import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { AccountSecrets, SecretVault, secretName } from "../src/agent/secrets.ts"
import { sqlStorage } from "./support/sql.ts"

const CHAT = "chat-1"

function host() {
  const sql = sqlStorage()
  sql.exec(`CREATE TABLE IF NOT EXISTS dex_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  return {
    sql,
    encrypt: async (value: string) => `sealed:${value}`,
    decrypt: async (sealed: string) => sealed.slice("sealed:".length),
    publish: () => undefined,
  }
}

/** Placeholders as the masks write them, and the values they stand for. */
function unmask(text: string, chat: ReadonlyMap<string, string>, account: ReadonlyMap<string, string>) {
  return text
    .replace(/\{\{secret:([a-z0-9_-]{1,64})\}\}/g, (match, name: string) => chat.get(name) ?? match)
    .replace(/\$([A-Z]+)/g, (match, name: string) => account.get(name) ?? match)
}

// Secret names that differ only in "-" vs "_" read the same as environment variables.
const tiny = gen.constantFrom("a", "b", "-", "_")
const separated = gen.tuple(gen.constantFrom("a", "b"), gen.constantFrom("-", "_"), gen.constantFrom("a", "b")).map((parts) => parts.join(""))
// Names and values share a two-letter alphabet, so values often turn up inside other secrets' placeholders.
const ab = gen.constantFrom("a", "b")
const chatSecret = gen.record({ field: gen.stringOf(ab, { minLength: 1, maxLength: 6 }), value: gen.stringOf(ab, { minLength: 4, maxLength: 6 }) })
const accountSecret = gen.record({
  name: gen.stringOf(gen.constantFrom("A", "B"), { minLength: 1, maxLength: 4 }),
  value: gen.stringOf(ab, { minLength: 4, maxLength: 6 }),
})
const piece = gen.oneOf(gen.stringOf(ab, { maxLength: 3 }), gen.int({ min: 0, max: 5 }))

propTest(
  "secretName: every field becomes a name a placeholder can carry",
  property(gen.string({ maxLength: 80, charset: "unicode" }), async (field) => {
    const name = secretName(field)
    assert.match(name, /^[a-z0-9_-]{1,64}$/)
    const vault = new SecretVault(host())
    assert.equal(await vault.store(CHAT, field, "value-1"), name)
    assert.equal(await vault.fill(CHAT, `{{secret:${name}}}`), "value-1")
  })
)

propTest(
  "command: each placeholder reaches the shell as its own secret's value",
  property(
    gen.array(gen.record({ field: gen.oneOf(separated, gen.stringOf(tiny, { minLength: 1, maxLength: 3 })), value: gen.string({ minLength: 1, maxLength: 8, charset: "ascii_printable" }) }), {
      minLength: 1,
      maxLength: 4,
    }),
    async (secrets) => {
      const vault = new SecretVault(host())
      const expected = new Map<string, string>()
      for (const secret of secrets) expected.set(await vault.store(CHAT, secret.field, secret.value), secret.value)
      const names = [...expected.keys()]
      const template = `printf '%s\\0' ${names.map((name) => `"{{secret:${name}}}"`).join(" ")}`
      const { command, env } = await vault.command(CHAT, template)
      assert.ok(env, "a command with placeholders needs an env script")
      const shape = (text: string) => text.replace(/\{\{secret:[a-z0-9_-]+\}\}|\$\{DEX_SECRET_[A-Z0-9_]+\}/g, "<secret>")
      assert.equal(shape(command), shape(template), "the command carries variables in place of placeholders, never values")
      const printed = execFileSync("sh", ["-c", `${env}\n${command}`], { encoding: "utf8" }).split("\0").slice(0, -1)
      assert.deepEqual(printed, [...expected.values()])
    }
  )
)

propTest(
  "mask: chat and account masks hide every value, and unmasking gives the text back",
  property(
    gen.array(chatSecret, { minLength: 1, maxLength: 3 }),
    gen.array(accountSecret, { maxLength: 2 }),
    gen.array(piece, { maxLength: 8 }),
    async (chatSecrets, accountSecrets, pieces, cx) => {
      const store = host()
      const vault = new SecretVault(store)
      const account = new AccountSecrets(store)
      for (const secret of chatSecrets) await vault.store(CHAT, secret.field, secret.value)
      for (const secret of accountSecrets) await account.save(secret.name, secret.value)
      const chat = await vault.prepare(CHAT)
      const saved = await account.load()
      const values = [...chat.values(), ...saved.values()]
      const text = pieces.map((part) => (typeof part === "number" ? values[part % values.length] : part)).join("")

      // The order the agent applies them in (DexAgent's vmHost.mask).
      const masked = account.mask(vault.mask(CHAT, text))
      cx.collect(masked === text ? "nothing to mask" : "masked")
      const outside = masked.replace(/\{\{secret:[a-z0-9_-]{1,64}\}\}|\$[A-Z]+/g, "\0")
      for (const value of values) assert.ok(!outside.includes(value), `${JSON.stringify(value)} left unmasked in ${JSON.stringify(masked)}`)
      assert.equal(unmask(masked, chat, saved), text, `masked as ${JSON.stringify(masked)}`)
    }
  )
)
