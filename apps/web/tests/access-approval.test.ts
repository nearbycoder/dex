import assert from "node:assert/strict"
import { test } from "node:test"
import { AccessCenter, type AccessHost } from "../src/agent/access.ts"
import type { DexState } from "../src/shared/protocol.ts"
import { sqlStorage } from "./support/sql.ts"

// A chat asked to run a gated MCP tool, then was deleted before the user answered: the answer still settles the
// request, and the user isn't told it failed.
function access(tellChat: AccessHost["tellChat"]) {
  const sql = sqlStorage()
  const ran: string[] = []
  const center = new AccessCenter({
    sql,
    operations: {} as AccessHost["operations"],
    state: () => ({ sessions: [] }) as unknown as DexState,
    publish: () => {},
    sign: async () => "signature",
    tellChat,
    runMcpTool: async (_server, tool) => {
      ran.push(tool)
      return { ok: true, text: "sent" }
    }
  })
  const ask = (id: string) =>
    sql.exec(
      `INSERT INTO dex_pending (id, session_id, operation, args, summary, created_at, status) VALUES (?, 'gone', 'mcp_tool', ?, 'Run Mail tool "send"', ?, 'pending')`,
      id,
      JSON.stringify({ serverId: "mail", tool: "send", args: {} }),
      Date.now()
    )
  const status = (id: string) => sql.exec<{ status: string }>(`SELECT status FROM dex_pending WHERE id = ?`, id).one().status
  return { center, ask, status, ran }
}

const chatGone = async () => {
  throw new Error("That chat no longer exists.")
}

test("access: approving a request whose chat is gone runs it and reports success", async () => {
  const { center, ask, status, ran } = access(chatGone)
  ask("approve-me")
  await center.resolve("approve-me", true)
  assert.deepEqual(ran, ["send"])
  assert.equal(status("approve-me"), "approved")
})

test("access: declining a request whose chat is gone settles it", async () => {
  const { center, ask, status, ran } = access(chatGone)
  ask("decline-me")
  await center.resolve("decline-me", false)
  assert.deepEqual(ran, [])
  assert.equal(status("decline-me"), "declined")
})

test("access: the chat hears how its request was settled", async () => {
  const told: string[] = []
  const { center, ask } = access(async (_session, text) => {
    told.push(text)
  })
  ask("approve-me")
  await center.resolve("approve-me", true)
  assert.match(told[0] ?? "", /^\[Confirmed\] Run Mail tool "send"\. Result:\nsent$/)
})
