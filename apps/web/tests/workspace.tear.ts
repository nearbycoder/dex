// Model test: the agent's workspace, changed by file writes, deletes and shell commands, two at a time (a chat's
// command runs while the Files page saves a file). After every round, search lists exactly the files there are, no
// path is both a file and a folder, and nothing is over a size limit. A write or delete is checked exactly (it runs
// without yielding), and so is a shell command that ran alone: its changes are saved together, or, when they can't
// be, none are and it says so. Run with `npm run test:tear`.
import { Bash, InMemoryFs } from "just-bash"
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import { SearchIndex } from "../src/agent/search-index.ts"
import { WORKSPACE_ROOT, Workspace } from "../src/agent/workspace.ts"
import { durableStorage } from "./support/sql.ts"

const MAX_FILE = 16
const MAX_TOTAL = 40
const NOT_SAVED = /^dex: nothing this command changed in \/workspace was saved: /m

type Act = { op: "write"; path: string; text: string } | { op: "remove"; path: string } | { op: "bash"; script: string }

interface App {
  workspace: Workspace
  sql: SqlStorage
  /** Acts started so far, and shell commands still running. */
  started: number
  running: number
  faults: string[]
}

interface Snap {
  faults: string[]
  unsearchable: string[]
  broken: string[]
}

type Files = Map<string, string>

const utf8 = new TextEncoder()
const size = (text: string) => utf8.encode(text).length
const total = (files: Files) => [...files.values()].reduce((sum, text) => sum + size(text), 0)
const show = (files: Files) => JSON.stringify(Object.fromEntries([...files].map(([path, text]) => [path.slice(WORKSPACE_ROOT.length + 1), text])))
const same = (a: Files, b: Files) => a.size === b.size && [...a].every(([path, text]) => b.get(path) === text)
const resolve = (path: string) => (path === "." ? WORKSPACE_ROOT : `${WORKSPACE_ROOT}/${path}`)
const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`)
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

function files(app: App): Files {
  return new Map(app.workspace.list().map((file) => [file.path, app.workspace.readText(file.path) ?? ""]))
}

/** Whether a file at `path` would collide with these: a folder there, or a file where one of its folders goes. */
const clashes = (files: Files, path: string) => [...files.keys()].some((other) => other.startsWith(`${path}/`) || path.startsWith(`${other}/`))

/** What `script` leaves in /workspace when run on `start`, as the command itself sees it. */
async function commandView(start: Files, script: string): Promise<Files> {
  const fs = new InMemoryFs()
  fs.mkdirSync(WORKSPACE_ROOT, { recursive: true })
  for (const [path, text] of start) {
    fs.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true })
    await fs.writeFile(path, text)
  }
  await new Bash({ fs, cwd: WORKSPACE_ROOT }).exec(script)
  const view: Files = new Map()
  for (const path of fs.getAllPaths()) {
    if (path.startsWith(`${WORKSPACE_ROOT}/`) && (await fs.lstat(path)).isFile) view.set(path, await fs.readFile(path))
  }
  return view
}

function write(app: App, path: string, text: string) {
  app.started++
  const before = files(app)
  const target = resolve(path)
  const grown = total(before) - size(before.get(target) ?? "") + size(text)
  const allowed = size(text) <= MAX_FILE && !clashes(before, target) && !(grown > MAX_TOTAL && grown > total(before))
  let outcome = "written"
  try {
    app.workspace.write(path, text)
  } catch (error) {
    outcome = message(error)
  }
  const expected = allowed ? new Map(before).set(target, text) : before
  const after = files(app)
  if (!same(after, expected)) app.faults.push(`writing ${path} (${outcome}) left ${show(after)}, not ${show(expected)}`)
  return outcome
}

function remove(app: App, path: string) {
  app.started++
  const before = files(app)
  const target = resolve(path)
  let outcome: string
  try {
    outcome = app.workspace.remove(path) ? "removed" : "nothing there"
  } catch (error) {
    outcome = message(error)
  }
  if (target === WORKSPACE_ROOT && (outcome === "removed" || outcome === "nothing there")) app.faults.push(`deleting the whole workspace wasn't refused`)
  const expected = target === WORKSPACE_ROOT ? before : new Map([...before].filter(([file]) => !inside(file, target)))
  const after = files(app)
  if (!same(after, expected)) app.faults.push(`deleting ${path} (${outcome}) left ${show(after)}, not ${show(expected)}`)
  return outcome
}

async function bash(app: App, script: string) {
  const others = app.running
  const ticket = ++app.started
  app.running++
  const start = files(app)
  let result: { stderr: string; exitCode: number }
  try {
    result = await app.workspace.bash(script)
  } catch (error) {
    app.faults.push(`"${script}" threw (${message(error)}) instead of reporting what it couldn't save`)
    return "threw"
  } finally {
    app.running--
  }
  const after = files(app)
  const saved = !NOT_SAVED.test(result.stderr)
  if (!saved && result.exitCode === 0) app.faults.push(`"${script}" saved nothing but exited 0`)
  if (others === 0 && app.started === ticket) {
    // Nothing else ran meanwhile, so this is exactly what it should have done.
    const view = await commandView(start, script)
    const fits = [...view.values()].every((text) => size(text) <= MAX_FILE) && !(total(view) > MAX_TOTAL && total(view) > total(start))
    const expected = fits ? view : start
    if (!same(after, expected)) app.faults.push(`"${script}" on ${show(start)} left ${show(after)}, not ${show(expected)}`)
    if (saved !== fits) app.faults.push(`"${script}" on ${show(start)} reported ${saved ? "saving" : "not saving"} its changes, which ${fits ? "fit" : "don't fit"}`)
  }
  return saved ? `exit ${result.exitCode}` : "not saved"
}

const workspaceHost = host<App, Act, unknown, Snap>({
  open: () => {
    const storage = durableStorage()
    const search = new SearchIndex(storage.sql)
    const workspace = new Workspace(storage, { onChange: (change) => search.fileChanged(change), maxFileBytes: MAX_FILE, maxWorkspaceBytes: MAX_TOTAL })
    return { workspace, sql: storage.sql, started: 0, running: 0, faults: [] }
  },
  act: (app, action) => {
    switch (action.op) {
      case "write":
        return write(app, action.path, action.text)
      case "remove":
        return remove(app, action.path)
      case "bash":
        return bash(app, action.script)
    }
  },
  observe: (app) => {
    const actual = files(app)
    const rows = app.sql.exec<{ item_id: string; body: string }>(`SELECT item_id, body FROM dex_search_fts WHERE kind = 'file'`).toArray()
    const listed: Files = new Map(rows.map((row) => [row.item_id, row.body]))
    const unsearchable: string[] = []
    if (rows.length !== listed.size) unsearchable.push(`search lists a file twice: ${rows.map((row) => row.item_id).join(", ")}`)
    if (!same(listed, actual)) unsearchable.push(`search finds ${show(listed)}, but the files are ${show(actual)}`)
    const broken: string[] = []
    for (const path of actual.keys()) if (clashes(new Map([...actual].filter(([other]) => other !== path)), path)) broken.push(`${path} is both a file and a folder`)
    for (const [path, text] of actual) if (size(text) > MAX_FILE) broken.push(`${path} is over the file limit`)
    if (total(actual) > MAX_TOTAL) broken.push(`the workspace holds ${total(actual)} bytes, over its limit`)
    return { faults: [...app.faults], unsearchable, broken }
  }
})

export default test<Act, undefined, { workspace: typeof workspaceHost }>({
  id: "workspace",
  maxSteps: 12,
  concurrency: 2,
  hosts: { workspace: workspaceHost },
  choices(): Choice<Act>[] {
    const writes: Array<[string, string]> = [["a", "1"], ["a/b", "22"], ["docs/x", "doc"], ["Docs", "up"], ["g", "123456789012345"], ["f", "12345678901234567"]]
    const scripts = [
      "mkdir -p a && echo hi > a/b",
      "rm -rf a && echo file > a",
      "rm -rf a && mkdir a && echo x > a/b",
      "mkdir -p docs && echo note > docs/x",
      "rm -rf docs",
      "mv a z",
      "cp -r docs d2",
      "printf %017d 0 > big",
      "printf %015d 0 > p && printf %015d 0 > q && printf %015d 0 > r",
      "true"
    ]
    return [
      ...writes.map(([path, text]) => choice<Act>({ op: "write", path, text })),
      ...["a", "docs", "Docs", "."].map((path) => choice<Act>({ op: "remove", path })),
      ...scripts.map((script) => choice<Act>({ op: "bash", script }, 2))
    ]
  },
  act(w, action) {
    w.hosts.workspace.send(action)
  },
  check(w) {
    const snap = w.snapshots.workspace
    expect(snap.faults, "every-change-is-whole-and-exact").toEqual([])
    expect(snap.unsearchable, "search-lists-exactly-the-files").toEqual([])
    expect(snap.broken, "no-file-is-a-folder-or-over-a-limit").toEqual([])
  }
})
