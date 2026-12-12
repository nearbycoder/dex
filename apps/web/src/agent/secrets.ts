/**
 * Secrets you type into a chat's password fields (API keys, tokens). The value never enters the transcript: the
 * chat sees `{{secret:<name>}}`, which the VM tools fill in on the VM, and any tool output that contains a value is
 * masked back to its placeholder before the model or the Machine page sees it. Stored encrypted, per chat, and
 * deleted with the chat.
 */

const PLACEHOLDER = /\{\{\s*secret:([a-z0-9_-]{1,64})\s*\}\}/gi

export const secretName = (field: string) =>
  field
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "secret"

const envName = (name: string) => `DEX_SECRET_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A chat secret's placeholder as `mask` writes it; a later mask (the account secrets') leaves these alone. */
const MASKED = String.raw`\{\{secret:[a-z0-9_-]{1,64}\}\}`

/** Values shorter than this aren't masked: they'd turn up in ordinary output too often. */
const MIN_MASKED = 4

type Masker = (text: string) => string

/**
 * Swaps each value (keys of `names`, which maps values to secret names) in a text for its placeholder, in one pass:
 * where several values start at the same place the longest wins, and placeholders already in the text stay as they
 * are. Replacing one value after another would let a shorter value match inside the placeholder just written for a
 * longer one (a value that's another secret's name).
 */
function masker(names: ReadonlyMap<string, string>, placeholder: (name: string) => string): Masker | null {
  const values = [...names.keys()].filter((value) => value.length >= MIN_MASKED)
  if (!values.length) return null
  const pattern = new RegExp(`${values.sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")}|${MASKED}`, "g")
  return (text) =>
    text.replace(pattern, (match) => {
      const name = names.get(match)
      return name === undefined ? match : placeholder(name)
    })
}

/**
 * Values to mask, by value: the current ones and any they replaced since being loaded, because a command started
 * before a change can still print the old value.
 */
function remembered(seen: Map<string, string> | undefined, values: ReadonlyMap<string, string>) {
  const names = seen ?? new Map<string, string>()
  for (const [name, value] of values) names.set(value, name)
  return names
}

export interface SecretHost {
  readonly sql: SqlStorage
  encrypt(value: string): Promise<string>
  decrypt(sealed: string): Promise<string | null>
}

export class SecretVault {
  /**
   * Decrypted values by chat, loaded before a tool runs, so masking streamed output can be synchronous. A change
   * updates them in place: dropping them would turn masking off for output still streaming.
   */
  private readonly loaded = new Map<string, ReadonlyMap<string, string>>()
  private readonly seen = new Map<string, Map<string, string>>()
  private readonly maskers = new Map<string, Masker | null>()
  /** Counts changes, so a load that was decrypting while one landed reads again instead of caching old values. */
  private changes = 0

  constructor(private readonly host: SecretHost & { readonly skipInit?: boolean }) {
    if (host.skipInit) return
    host.sql.exec(`CREATE TABLE IF NOT EXISTS dex_chat_secrets (
      session_id TEXT NOT NULL, name TEXT NOT NULL, sealed TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (session_id, name))`)
  }

  private cache(sessionId: string, values: ReadonlyMap<string, string>) {
    const seen = remembered(this.seen.get(sessionId), values)
    this.loaded.set(sessionId, values)
    this.seen.set(sessionId, seen)
    this.maskers.set(sessionId, masker(seen, (name) => `{{secret:${name}}}`))
  }

  async store(sessionId: string, field: string, value: string) {
    const name = secretName(field)
    this.host.sql.exec(
      `INSERT INTO dex_chat_secrets (session_id, name, sealed, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id, name) DO UPDATE SET sealed = excluded.sealed, created_at = excluded.created_at`,
      sessionId, name, await this.host.encrypt(value), Date.now()
    )
    this.changes++
    const loaded = this.loaded.get(sessionId)
    if (loaded) this.cache(sessionId, new Map(loaded).set(name, value))
    return name
  }

  names(sessionId: string): string[] {
    return this.host.sql
      .exec<{ name: string }>(`SELECT name FROM dex_chat_secrets WHERE session_id = ? ORDER BY created_at`, sessionId)
      .toArray()
      .map((row) => row.name)
  }

  forget(sessionId: string) {
    this.host.sql.exec(`DELETE FROM dex_chat_secrets WHERE session_id = ?`, sessionId)
    this.changes++
    this.loaded.delete(sessionId)
    this.seen.delete(sessionId)
    this.maskers.delete(sessionId)
  }

  /** Loads a chat's values for `fill` and `mask`. */
  async prepare(sessionId: string): Promise<ReadonlyMap<string, string>> {
    for (;;) {
      const cached = this.loaded.get(sessionId)
      if (cached) return cached
      const changes = this.changes
      const rows = this.host.sql.exec<{ name: string; sealed: string }>(`SELECT name, sealed FROM dex_chat_secrets WHERE session_id = ?`, sessionId).toArray()
      const decrypted = await Promise.all(rows.map(async (row) => [row.name, await this.host.decrypt(row.sealed)] as const))
      if (changes !== this.changes) continue
      const values = new Map<string, string>()
      for (const [name, value] of decrypted) if (value) values.set(name, value)
      this.cache(sessionId, values)
      return values
    }
  }

  private lookup(values: ReadonlyMap<string, string>, name: string) {
    const value = values.get(name.toLowerCase())
    if (value === undefined) {
      const known = [...values.keys()]
      throw new Error(`No secret named ${name} in this chat.${known.length ? ` It has: ${known.join(", ")}.` : " Ask the user for it with a password field (render_ui)."}`)
    }
    return value
  }

  /** File content with its placeholders replaced by the values (for vm_write_file). */
  async fill(sessionId: string, content: string) {
    if (!content.includes("{{")) return content
    PLACEHOLDER.lastIndex = 0
    if (!PLACEHOLDER.test(content)) return content
    const values = await this.prepare(sessionId)
    PLACEHOLDER.lastIndex = 0
    return content.replace(PLACEHOLDER, (_match, name: string) => this.lookup(values, name))
  }

  /**
   * A command with its placeholders turned into environment variables, and a script defining them that the VM
   * sources from a file and deletes, so values never appear in the command, the activity log, or `ps`.
   */
  async command(sessionId: string, command: string): Promise<{ command: string; env: string | null }> {
    if (!command.includes("{{")) return { command, env: null }
    const used = new Set<string>()
    for (const match of command.matchAll(PLACEHOLDER)) used.add(match[1]!.toLowerCase())
    if (!used.size) return { command, env: null }
    const values = await this.prepare(sessionId)
    // "api-key" and "api_key" both read as API_KEY: the second gets a numbered variable of its own.
    const variables = new Map<string, string>()
    const taken = new Set<string>()
    for (const name of used) {
      let variable = envName(name)
      for (let n = 2; taken.has(variable); n++) variable = `${envName(name)}_${n}`
      taken.add(variable)
      variables.set(name, variable)
    }
    const env = [...variables].map(([name, variable]) => `export ${variable}=${shellQuote(this.lookup(values, name))}`).join("\n")
    return { command: command.replace(PLACEHOLDER, (_match, name: string) => `\${${variables.get(name.toLowerCase())}}`), env }
  }

  /** Text with any secret value of the chat replaced by its placeholder. Uses values loaded by `prepare`. */
  mask(sessionId: string, text: string) {
    const mask = this.maskers.get(sessionId)
    return mask && text ? mask(text) : text
  }
}

/** An account secret's name is the environment variable it becomes on VMs. */
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/
const RESERVED = /^(PATH|HOME|USER|SHELL|PWD|LANG|TERM|DISPLAY|HOSTNAME|DEX_SECRET_.*)$/

/** Where VMs keep them: sourced by login and interactive shells and by every vm_exec command. */
export const VM_ENV_FILE = "/home/user/.config/dex/env"

/**
 * Secrets you save once in Settings (API keys for CLIs and services) that every chat's VM gets as environment
 * variables. Values are write-only: never sent to the browser or shown to a chat, masked in VM output.
 */
export class AccountSecrets {
  /**
   * Decrypted values once loaded. A change updates them in place: dropping them would turn masking off. Replaced
   * and removed values stay masked: running commands and the VM's env file can still have them.
   */
  private cache: ReadonlyMap<string, string> | null = null
  private seen = new Map<string, string>()
  private masker: Masker | null = null
  /** Counts changes, so a load that was decrypting while one landed reads again instead of caching old values. */
  private changes = 0
  private listCache: Array<{ name: string; note: string; updatedAt: number }> | null = null
  private versionCache: number | null = null

  constructor(private readonly host: SecretHost & { readonly skipInit?: boolean; publish: (secrets: Array<{ name: string; note: string; updatedAt: number }>) => void }) {
    if (host.skipInit) return
    host.sql.exec(`CREATE TABLE IF NOT EXISTS dex_account_secrets (
      name TEXT PRIMARY KEY, sealed TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
  }

  list() {
    if (!this.listCache) {
      this.listCache = this.host.sql
        .exec<{ name: string; note: string; updated_at: number }>(`SELECT name, note, updated_at FROM dex_account_secrets ORDER BY name`)
        .toArray()
        .map((row) => ({ name: row.name, note: row.note, updatedAt: row.updated_at }))
    }
    return this.listCache
  }

  refresh() {
    this.host.publish(this.list())
  }

  /** Changes on every save or delete, so VMs know to rewrite their env file. */
  version(): number {
    if (this.versionCache === null) {
      const row = this.host.sql.exec<{ value: string }>(`SELECT value FROM dex_meta WHERE key = 'account_secrets_version'`).toArray()[0]
      this.versionCache = Number(row?.value ?? 0)
    }
    return this.versionCache
  }

  private remember(values: ReadonlyMap<string, string>) {
    this.cache = values
    this.seen = remembered(this.seen, values)
    this.masker = masker(this.seen, (name) => `$${name}`)
  }

  /** Records a change: the version VMs compare, the cached values (`value` undefined: the name is gone), the list. */
  private bump(name: string, value: string | null | undefined) {
    const nextVersion = this.version() + 1
    this.host.sql.exec(
      `INSERT INTO dex_meta (key, value) VALUES ('account_secrets_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      String(nextVersion)
    )
    this.versionCache = nextVersion
    this.changes++
    if (this.cache && value !== null) {
      const values = new Map(this.cache)
      if (value === undefined) values.delete(name)
      else values.set(name, value)
      this.remember(values)
    }
    this.listCache = null
    this.refresh()
  }

  /** Saves a secret. A value is required for a new one; omitted, an existing one keeps its value (a note edit). */
  async save(name: string, value: string | undefined, note = "") {
    const key = name.trim().toUpperCase()
    if (!ENV_NAME.test(key)) throw new Error("Use an environment variable name: capital letters, digits, and underscores (e.g. MY_API_KEY).")
    if (RESERVED.test(key)) throw new Error(`${key} is reserved on VMs; pick another name.`)
    const existing = this.host.sql.exec<{ sealed: string }>(`SELECT sealed FROM dex_account_secrets WHERE name = ?`, key).toArray()[0]
    if (!value && !existing) throw new Error("Enter the secret's value.")
    if (value && value.length > 10_000) throw new Error("That value is too long (10,000 characters at most).")
    if (value?.includes("\n")) throw new Error("Values must be one line.")
    const now = Date.now()
    this.host.sql.exec(
      `INSERT INTO dex_account_secrets (name, sealed, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET sealed = excluded.sealed, note = excluded.note, updated_at = excluded.updated_at`,
      key, value ? await this.host.encrypt(value) : existing!.sealed, note.trim().slice(0, 200), now, now
    )
    // A note edit (no value) leaves the cached value as it is.
    this.bump(key, value || null)
    return key
  }

  remove(name: string) {
    const removed = this.host.sql.exec(`DELETE FROM dex_account_secrets WHERE name = ?`, name).rowsWritten > 0
    if (removed) this.bump(name, undefined)
    return removed
  }

  /** Decrypted values, for the VM env file and for masking. */
  async load(): Promise<ReadonlyMap<string, string>> {
    for (;;) {
      if (this.cache) return this.cache
      const changes = this.changes
      const rows = this.host.sql.exec<{ name: string; sealed: string }>(`SELECT name, sealed FROM dex_account_secrets`).toArray()
      const decrypted = await Promise.all(rows.map(async (row) => [row.name, await this.host.decrypt(row.sealed)] as const))
      if (changes !== this.changes) continue
      const values = new Map<string, string>()
      for (const [name, value] of decrypted) if (value) values.set(name, value)
      this.remember(values)
      return values
    }
  }

  /** The VM's env file: one `export NAME='value'` per secret. */
  async envFile() {
    const values = await this.load()
    return [...values].map(([name, value]) => `export ${name}=${shellQuote(value)}`).join("\n") + (values.size ? "\n" : "")
  }

  /** Text with any account secret value replaced by `$NAME`. Uses values loaded by `load`. */
  mask(text: string) {
    return this.masker && text ? this.masker(text) : text
  }
}

/** Makes VM shells load the env file: login shells (~/.profile) and interactive ones (~/.bashrc). */
export const VM_ENV_HOOK = `chmod 600 ${VM_ENV_FILE}; for f in ~/.profile ~/.bashrc; do grep -qs 'config/dex/env' "$f" || echo '[ -f ~/.config/dex/env ] && . ~/.config/dex/env' >> "$f"; done`
