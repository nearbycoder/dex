// A Durable Object `SqlStorage` over node:sqlite (Node and Bun both have it), so agent
// modules that take `sql` run against real SQLite in tests.
import { DatabaseSync } from "node:sqlite"

type Row = Record<string, SqlStorageValue>
type Binding = SqlStorageValue | Uint8Array

/** Splits a script into statements at semicolons outside quotes and comments. */
function statements(script: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let i = 0; i < script.length; i++) {
    const char = script[i]
    if (char === "'" || char === '"' || char === "`") {
      const close = script.indexOf(char, i + 1)
      i = close === -1 ? script.length : close
    } else if (char === "-" && script[i + 1] === "-") {
      const end = script.indexOf("\n", i)
      i = end === -1 ? script.length : end
    } else if (char === "/" && script[i + 1] === "*") {
      const end = script.indexOf("*/", i + 2)
      i = end === -1 ? script.length : end + 1
    } else if (char === ";") {
      parts.push(script.slice(start, i))
      start = i + 1
    }
  }
  parts.push(script.slice(start))
  return parts.filter((part) => part.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim())
}

class Cursor<T extends Row> implements Iterator<T>, Iterable<T> {
  readonly columnNames: string[]
  readonly rowsRead: number

  constructor(
    private readonly rows: T[],
    readonly rowsWritten: number
  ) {
    this.columnNames = rows[0] ? Object.keys(rows[0]) : []
    this.rowsRead = rows.length
  }

  next(): IteratorResult<T> {
    const value = this.rows.shift()
    return value === undefined ? { done: true, value: undefined } : { done: false, value }
  }

  toArray(): T[] {
    return this.rows.splice(0)
  }

  one(): T {
    const rows = this.toArray()
    if (rows.length !== 1) throw new Error(`Expected exactly one row from the query, got ${rows.length}`)
    return rows[0]!
  }

  *raw<U extends SqlStorageValue[]>(): IterableIterator<U> {
    for (const row of this.toArray()) yield Object.values(row) as U
  }

  [Symbol.iterator]() {
    return this
  }
}

/** A fresh in-memory database behind the `SqlStorage` interface agent code takes. */
export function sqlStorage(db = new DatabaseSync(":memory:")): SqlStorage {
  const changes = db.prepare("SELECT total_changes() AS n")
  const total = () => Number((changes.get() as { n: number }).n)
  const bind = (value: Binding) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)
  const storage = {
    exec<T extends Row>(query: string, ...bindings: Binding[]) {
      const parts = statements(query)
      const before = total()
      let rows: T[] = []
      parts.forEach((part, index) => {
        const args = index === parts.length - 1 ? bindings.map(bind) : []
        rows = db.prepare(part).all(...(args as never[])).map((row) => ({ ...row }) as T)
      })
      return new Cursor<T>(rows, total() - before)
    },
    get databaseSize() {
      return Number((db.prepare("SELECT page_count * page_size AS size FROM pragma_page_count(), pragma_page_size()").get() as { size: number }).size)
    },
    Cursor,
    Statement: class {},
  }
  return storage as unknown as SqlStorage
}

/** `sql` with `transactionSync`, as a Durable Object's storage has them: a throw rolls the whole closure back. */
export function durableStorage(db = new DatabaseSync(":memory:")) {
  return {
    sql: sqlStorage(db),
    transactionSync<T>(closure: () => T): T {
      db.exec("BEGIN")
      try {
        const result = closure()
        db.exec("COMMIT")
        return result
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    }
  }
}
