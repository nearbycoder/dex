import assert from "node:assert/strict"
import { test } from "node:test"
import { assume, gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import type { SessionMeta } from "../src/shared/protocol.ts"
import { parseSpaceUpdates, SPACE_UPDATE_SEPARATOR, spaceThreads, spaceUpdate, threadStatus } from "../src/shared/spaces.ts"

const session = (patch: Partial<SessionMeta>): SessionMeta => ({
  id: "s1",
  title: "Thread",
  model: "m",
  thinking: "medium",
  createdAt: 1,
  updatedAt: 1,
  busy: false,
  agentId: null,
  mcpServers: [],
  projectId: null,
  characterId: null,
  muted: true,
  settledAt: null,
  snoozedUntil: null,
  ...patch
})

test("an update reads back as what it said", () => {
  const text = spaceUpdate({ id: "abc123", title: "Fix the “login” bug" }, "finished", "Fixed it.\n\nPR: #42")
  assert.deepEqual(parseSpaceUpdates(text), [{ threadId: "abc123", title: 'Fix the "login" bug', outcome: "finished", body: "Fixed it.\n\nPR: #42" }])
})

test("joined updates read back one by one, bodies optional", () => {
  const text = [spaceUpdate({ id: "a", title: "One" }, "failed", "Rate limited"), spaceUpdate({ id: "b", title: "Two" }, "stopped", "")].join(SPACE_UPDATE_SEPARATOR)
  const updates = parseSpaceUpdates(text)
  assert.equal(updates?.length, 2)
  assert.equal(updates?.[0]?.outcome, "failed")
  assert.equal(updates?.[1]?.body, "")
})

test("an update whose body has a rule in it reads back whole", () => {
  const text = [spaceUpdate({ id: "a", title: "One" }, "finished", "Did the thing.\n\n---\n\nDetails after a rule."), spaceUpdate({ id: "b", title: "Two" }, "stopped", "")].join(SPACE_UPDATE_SEPARATOR)
  assert.deepEqual(parseSpaceUpdates(text), [
    { threadId: "a", title: "One", outcome: "finished", body: "Did the thing.\n\n---\n\nDetails after a rule." },
    { threadId: "b", title: "Two", outcome: "stopped", body: "" }
  ])
})

const threadId = gen.array(gen.constantFrom(..."aZ09_-"), { minLength: 1, maxLength: 8 }).map((chars) => chars.join(""))
/** Titles with quotes, brackets, and words an update's own line has (they're on one line). */
const title = gen
  .array(gen.constantFrom("Fix", "the", "“login”", '"quoted"', "(draft)", ")", "finished.", "[Space update]", "Thread", "—", ""), { maxLength: 6 })
  .map((words) => words.join(" "))
const outcome = gen.constantFrom("finished" as const, "failed" as const, "stopped" as const)
/** Bodies (a thread's last reply) with rules, the separator itself, tables, code, and lines like an update's. */
const body = gen
  .array(
    gen.constantFrom(
      "Fixed it.",
      "PR: #42",
      "\n",
      "\n\n",
      "---",
      SPACE_UPDATE_SEPARATOR,
      "\n---\n",
      " ",
      "***",
      "| a | b |",
      "```\ncode\n```",
      "[Space update] ",
      "Thread “x” (y) finished.",
      "Thread “x” (y) done.",
      "“x”"
    ),
    { maxLength: 12 }
  )
  .map((pieces) => pieces.join(""))
/** What only a next update starts with: the separator, then an update's whole first line. */
const NEXT_UPDATE = /\n\n---\n\n\[Space update\] Thread “.*?” \([^)\s]+\) (?:finished|failed|stopped)\.(?:\n\n|\s*$)/

propTest(
  "parseSpaceUpdates: joined updates read back as each thread's id, title, outcome and body, rules and all",
  property(gen.array(gen.tuple(threadId, title, outcome, body), { minLength: 1, maxLength: 4 }), (updates, cx) => {
    // A body with a whole update in it after the separator reads as two updates; nothing else is ambiguous.
    for (const [, , , text] of updates) assume(!NEXT_UPDATE.test(`\n\n${text.trim()}`))
    if (updates.some(([, , , text]) => text.includes("---"))) cx.collect("a body with a rule")
    const message = updates.map(([id, name, how, text]) => spaceUpdate({ id, title: name }, how, text)).join(SPACE_UPDATE_SEPARATOR)
    assert.deepEqual(
      parseSpaceUpdates(message),
      updates.map(([id, name, how, text]) => ({ threadId: id, title: name.replace(/[“”]/g, '"'), outcome: how, body: text.trim() }))
    )
  })
    .cover("a body with a rule", 10)
    // Found: a body that is a rule, or has one, was cut there.
    .example([[["a", "", "finished", "---"], ["a", "", "finished", ""]]])
    .example([[["a", "One", "finished", "Did the thing.\n\n---\n\nDetails after a rule."]]])
)

test("anything else isn't an update", () => {
  assert.equal(parseSpaceUpdates("Hello"), null)
  assert.deepEqual(parseSpaceUpdates("[Space update] something else"), [])
})

test("a thread's status: needs you, working, failed, done, new", () => {
  const pending = [{ id: "p", sessionId: "s1", operation: "x", summary: "", createdAt: 1, status: "pending" as const, result: null }]
  assert.equal(threadStatus(session({ busy: true }), pending), "needs_you")
  assert.equal(threadStatus(session({ busy: true })), "working")
  assert.equal(threadStatus(session({ failed: true, repliedAt: 2 })), "failed")
  assert.equal(threadStatus(session({ repliedAt: 2 })), "done")
  assert.equal(threadStatus(session({})), "new")
})

test("a space's threads leave out its coordinator and other spaces' chats", () => {
  const space = { id: "sp", name: "S", goal: "", projectId: null, sessionId: "coord", createdAt: 0, updatedAt: 0 }
  const sessions = [session({ id: "coord", spaceId: "sp" }), session({ id: "t1", spaceId: "sp", createdAt: 5 }), session({ id: "t2", spaceId: "sp", createdAt: 9 }), session({ id: "x", spaceId: "other" })]
  assert.deepEqual(spaceThreads(space, sessions).map((thread) => thread.id), ["t2", "t1"])
})
