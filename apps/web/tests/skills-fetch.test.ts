import assert from "node:assert/strict"
import { test } from "node:test"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { SkillCenter } from "../src/agent/skills.ts"
import { readBoundedText } from "../src/server/active-session.ts"
import { sqlStorage } from "./support/sql.ts"

const UTF8 = new TextEncoder()
const streamOf = (chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift()
      if (next === undefined) controller.close()
      else controller.enqueue(UTF8.encode(next))
    }
  })

propTest(
  "readBoundedText: a body over the limit is refused, and anything else comes back whole",
  property(gen.array(gen.constantFrom("a", "é", "日本", "🙂", "x".repeat(40)), { maxLength: 30 }), gen.int({ min: 0, max: 200 }), async (chunks, limit, cx) => {
    const text = chunks.join("")
    const size = UTF8.encode(text).byteLength
    cx.collect(size > limit ? "over" : "within")
    const read = await readBoundedText(new Response(streamOf([...chunks])), limit)
    assert.equal(read, size > limit ? "too-large" : text)
  })
)

// GitHub, as the skill fetcher sees it: a tree listing and raw files.
function github(files: Record<string, { size?: number; body: () => ReadableStream<Uint8Array> | string }>) {
  const fetched: string[] = []
  const fetch = async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes("/git/trees/")) {
      const tree = Object.entries(files).map(([path, file]) => ({ path, type: "blob", ...(file.size === undefined ? {} : { size: file.size }) }))
      return Response.json({ tree })
    }
    const path = decodeURIComponent(url.split("/HEAD/")[1] ?? "")
    fetched.push(path)
    const file = files[path]
    return file ? new Response(file.body()) : new Response("missing", { status: 404 })
  }
  return { fetch: fetch as typeof globalThis.fetch, fetched }
}

const center = () => new SkillCenter({ sql: sqlStorage(), publish: () => {}, githubToken: async () => null })
const manifest = (name: string) => `---\nname: ${name}\ndescription: Does ${name} things.\n---\n\nUse ${name}.\n`

test("skills: a SKILL.md bigger than its listing says is cut off, not read whole", async (t) => {
  let read = 0
  const chunk = "x".repeat(1_024)
  const huge = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        read += chunk.length
        if (read > 64 * 1024 * 1024) controller.close()
        else controller.enqueue(UTF8.encode(chunk))
      }
    })
  const fake = github({ "skills/big/SKILL.md": { body: huge } })
  t.mock.method(globalThis, "fetch", fake.fetch)
  await assert.rejects(center().fetch("octocat/skills", "big"), /too big/)
  assert.ok(read <= 300 * 1024, `read ${Math.round(read / 1024)} KB of it`)
})

test("skills: SKILL.md files listed as too big aren't fetched at all", async (t) => {
  const fake = github({
    "skills/big/SKILL.md": { size: 50 * 1024 * 1024, body: () => manifest("big") },
    "skills/small/SKILL.md": { size: 80, body: () => manifest("small") },
    "skills/other/SKILL.md": { size: 80, body: () => manifest("other") }
  })
  t.mock.method(globalThis, "fetch", fake.fetch)
  const skill = await center().fetch("octocat/skills", "small")
  assert.equal(skill.name, "small")
  await assert.rejects(center().fetch("octocat/skills", "big"), /No skill named big/)
  assert.ok(!fake.fetched.includes("skills/big/SKILL.md"), `fetched ${fake.fetched.join(", ")}`)
})

test("skills: a repo name with a dot segment never reaches GitHub", async (t) => {
  const fake = github({})
  const seen = t.mock.method(globalThis, "fetch", fake.fetch)
  await assert.rejects(center().fetch("../user", "x"), /Not a GitHub repo/)
  assert.equal(seen.mock.callCount(), 0)
})
