import { Bash, InMemoryFs } from "just-bash"
import type { WorkspaceFile } from "~/shared/protocol"

export const WORKSPACE_ROOT = "/workspace"
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_WORKSPACE_BYTES = 64 * 1024 * 1024

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** `notes/a.md`, `./notes/a.md` and `/workspace/notes/a.md` all name `/workspace/notes/a.md`. */
export const resolveWorkspacePath = (input: string): string => {
  const raw = input.trim().replace(/\\/g, "/")
  const absolute = raw.startsWith("/") ? raw : `${WORKSPACE_ROOT}/${raw}`
  const parts: string[] = []
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  const path = `/${parts.join("/")}`
  if (path !== WORKSPACE_ROOT && !path.startsWith(`${WORKSPACE_ROOT}/`)) {
    throw new Error(`Path must be inside ${WORKSPACE_ROOT}: ${input}`)
  }
  return path
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a === b) return true
  const len = a.length
  if (len !== b.length) return false
  let i = 0
  if (len >= 16 && (a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0) {
    const words = len >>> 2
    const wa = new Uint32Array(a.buffer, a.byteOffset, words)
    const wb = new Uint32Array(b.buffer, b.byteOffset, words)
    for (let w = 0; w < words; w++) {
      if (wa[w] !== wb[w]) return false
    }
    i = words << 2
  }
  for (; i < len; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
const sizeText = (bytes: number) => (bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${bytes} bytes`)

/**
 * The files inside a folder, given its path twice. A range rather than LIKE, which ignores case in SQLite: deleting
 * `Docs` mustn't take `docs/` with it.
 */
const INSIDE = `(path >= ? || '/' AND path < ? || '0')`

const UPSERT = `INSERT INTO dex_files (path, content, mtime, size) VALUES (?, ?, ?, ?)
  ON CONFLICT(path) DO UPDATE SET content = excluded.content, mtime = excluded.mtime, size = excluded.size`

/** A saved change to the workspace, with resolved paths. */
export interface WorkspaceChange {
  /** New or changed files. */
  readonly written: ReadonlyMap<string, Uint8Array>
  readonly removed: readonly string[]
  readonly mtime: number
}

export interface WorkspaceOptions {
  /** Hears about every change once it's saved, whoever made it (the search index keeps itself current this way). */
  onChange?: (change: WorkspaceChange) => void
  maxFileBytes?: number
  maxWorkspaceBytes?: number
  skipInit?: boolean
}

/** The parts of a Durable Object's storage the workspace uses. */
export type WorkspaceStorage = Pick<DurableObjectStorage, "sql" | "transactionSync">

export interface BashResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/**
 * The agent's files, kept in the Durable Object's SQLite so they survive
 * restarts. Shell commands run in just-bash, a simulated bash over an
 * in-memory copy of the workspace; changed files are written back afterwards.
 */
export class Workspace {
  private readonly sql: SqlStorage
  private readonly maxFileBytes: number
  private readonly maxWorkspaceBytes: number

  constructor(
    private readonly storage: WorkspaceStorage,
    private readonly options: WorkspaceOptions = {}
  ) {
    const sql = (this.sql = storage.sql)
    this.maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES
    this.maxWorkspaceBytes = options.maxWorkspaceBytes ?? MAX_WORKSPACE_BYTES
    if (!options.skipInit) {
      sql.exec(`CREATE TABLE IF NOT EXISTS dex_files (path TEXT PRIMARY KEY, content BLOB NOT NULL, mtime INTEGER NOT NULL, size INTEGER NOT NULL DEFAULT 0)`)
      const columns = sql.exec<{ name: string }>(`PRAGMA table_info(dex_files)`).toArray().map((c) => c.name)
      if (!columns.includes("size")) {
        sql.exec(`ALTER TABLE dex_files ADD COLUMN size INTEGER NOT NULL DEFAULT 0`)
        sql.exec(`UPDATE dex_files SET size = length(content)`)
      }
    }
  }

  list(): WorkspaceFile[] {
    return this.sql
      .exec<{ path: string; size: number; mtime: number }>(
        `SELECT path, size, mtime FROM dex_files ORDER BY path`
      )
      .toArray()
  }

  read(path: string): Uint8Array | undefined {
    const row = this.sql.exec<{ content: ArrayBuffer }>(`SELECT content FROM dex_files WHERE path = ?`, resolveWorkspacePath(path)).toArray()[0]
    return row ? new Uint8Array(row.content) : undefined
  }

  readText(path: string): string | undefined {
    const bytes = this.read(path)
    return bytes && decoder.decode(bytes)
  }

  write(path: string, content: string | Uint8Array) {
    const bytes = typeof content === "string" ? encoder.encode(content) : content
    this.apply(new Map([[resolveWorkspacePath(path), bytes]]), [])
  }

  /** Deletes a file, or a folder and everything in it. */
  remove(path: string): boolean {
    const resolved = resolveWorkspacePath(path)
    if (resolved === WORKSPACE_ROOT) throw new Error(`Choose a file or folder inside ${WORKSPACE_ROOT} to delete, not the whole workspace.`)
    const paths = this.sql
      .exec<{ path: string }>(`SELECT path FROM dex_files WHERE path = ? OR ${INSIDE}`, resolved, resolved, resolved)
      .toArray()
      .map((row) => row.path)
    if (paths.length > 0) this.apply(new Map(), paths)
    return paths.length > 0
  }

  /**
   * Saves deletions, then writes, as one change: if any of it would break a limit, or put a file where a folder is (or
   * a folder where a file is), none of it is saved and this throws.
   */
  private apply(written: ReadonlyMap<string, Uint8Array>, removed: readonly string[]) {
    for (const [path, bytes] of written) {
      if (path === WORKSPACE_ROOT) throw new Error(`Cannot write a file at ${WORKSPACE_ROOT}; choose a path inside it.`)
      if (bytes.length > this.maxFileBytes) throw new Error(`${path} is too large (${sizeText(bytes.length)}; the limit is ${sizeText(this.maxFileBytes)})`)
    }
    const mtime = Date.now()
    const hasWrites = written.size > 0
    this.storage.transactionSync(() => {
      const before = hasWrites ? this.totalBytes() : 0
      if (removed.length === 1) {
        this.sql.exec(`DELETE FROM dex_files WHERE path = ?`, removed[0]!)
      } else if (removed.length > 1) {
        // Batch deletes in chunks well below SQLite's bind parameter limit (999).
        for (let i = 0; i < removed.length; i += 200) {
          const chunk = removed.slice(i, i + 200)
          const placeholders = chunk.map(() => "?").join(",")
          this.sql.exec(`DELETE FROM dex_files WHERE path IN (${placeholders})`, ...chunk)
        }
      }
      if (hasWrites) {
        for (const [path, bytes] of written) {
          const clash = this.clash(path)
          if (clash) throw new Error(clash)
          this.sql.exec(UPSERT, path, bytes, mtime, bytes.length)
        }
        // Judged on the result, so a change that frees space always goes through.
        const total = this.totalBytes()
        if (total > this.maxWorkspaceBytes && total > before) throw new Error(`Workspace is full (limit ${sizeText(this.maxWorkspaceBytes)})`)
      }
    })
    this.options.onChange?.({ written, removed, mtime })
  }

  /** Why a file can't go at `path`: a folder is there, or a file sits where one of its folders would be. */
  private clash(path: string): string | null {
    const ancestors: string[] = []
    let slash = path.indexOf("/", WORKSPACE_ROOT.length + 1)
    while (slash !== -1) {
      ancestors.push(path.slice(0, slash))
      slash = path.indexOf("/", slash + 1)
    }
    if (ancestors.length === 0) {
      if (this.sql.exec(`SELECT 1 FROM dex_files WHERE ${INSIDE} LIMIT 1`, path, path).toArray().length > 0) {
        return `Cannot write ${path}: a directory with files already exists at that path.`
      }
      return null
    }
    const placeholders = ancestors.map(() => "?").join(",")
    const hit = this.sql
      .exec<{ path: string }>(
        `SELECT path FROM dex_files WHERE ${INSIDE} OR path IN (${placeholders}) LIMIT 1`,
        path,
        path,
        ...ancestors
      )
      .toArray()[0]
    if (!hit) return null
    if (hit.path.length > path.length) {
      return `Cannot write ${path}: a directory with files already exists at that path.`
    }
    return `Cannot write ${path}: ${hit.path} is an existing file.`
  }

  private totalBytes(): number {
    return this.sql.exec<{ total: number | null }>(`SELECT sum(size) AS total FROM dex_files`).one().total ?? 0
  }

  async bash(command: string, options: { signal?: AbortSignal; cwd?: string } = {}): Promise<BashResult> {
    // Read every file before the first await: other changes can land while the copy loads.
    const rows = this.sql.exec<{ path: string; content: ArrayBuffer }>(`SELECT path, content FROM dex_files`).toArray()
    const before = new Map<string, Uint8Array>()
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!
      before.set(row.path, new Uint8Array(row.content))
    }
    const fs = new InMemoryFs()
    const createdDirs = new Set<string>(["/", WORKSPACE_ROOT])
    fs.mkdirSync(WORKSPACE_ROOT, { recursive: true })
    for (const [path, bytes] of before) {
      const dir = path.slice(0, path.lastIndexOf("/")) || "/"
      if (!createdDirs.has(dir)) {
        fs.mkdirSync(dir, { recursive: true })
        let cur = dir
        while (cur.length > WORKSPACE_ROOT.length && !createdDirs.has(cur)) {
          createdDirs.add(cur)
          cur = cur.slice(0, cur.lastIndexOf("/"))
        }
      }
      fs.writeFileSync(path, bytes)
    }

    const shell = new Bash({
      fs,
      cwd: options.cwd ? resolveWorkspacePath(options.cwd) : WORKSPACE_ROOT,
      env: { HOME: WORKSPACE_ROOT, USER: "dex" },
      // Workers cannot pin DNS answers to connections, so just-bash's private-range guard would refuse
      // every request; Workers' own fetch cannot reach private networks anyway.
      network: { dangerouslyAllowFullInternetAccess: true, denyPrivateRanges: false }
    })
    const result = await shell.exec(command, { signal: options.signal })

    // Save what changed under the workspace (anything elsewhere, like /tmp, is scratch): all of it, or none.
    const written = new Map<string, Uint8Array>()
    const after = new Set<string>()
    const workspacePaths = fs.getAllPaths().filter((path) => path.startsWith(`${WORKSPACE_ROOT}/`))
    const inspected = await Promise.all(
      workspacePaths.map(async (path) => {
        const stat = await fs.lstat(path)
        if (!stat.isFile) return null
        return [path, await fs.readFileBuffer(path)] as const
      })
    )
    for (const entry of inspected) {
      if (!entry) continue
      const [path, bytes] = entry
      after.add(path)
      const previous = before.get(path)
      if (!previous || !sameBytes(previous, bytes)) written.set(path, bytes)
    }
    const removed = [...before.keys()].filter((path) => !after.has(path))
    if (written.size > 0 || removed.length > 0) {
      try {
        this.apply(written, removed)
      } catch (error) {
        const stderr = result.stderr && !result.stderr.endsWith("\n") ? `${result.stderr}\n` : result.stderr
        const note = `dex: nothing this command changed in ${WORKSPACE_ROOT} was saved: ${errorText(error)}\n`
        return { stdout: result.stdout, stderr: `${stderr}${note}`, exitCode: result.exitCode || 1 }
      }
    }
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }
  }
}
