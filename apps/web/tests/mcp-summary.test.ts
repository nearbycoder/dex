import assert from "node:assert/strict"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { summarizeMcpCall } from "../src/agent/mcp-tools.ts"

// The user approves a gated MCP call on its summary alone, and the model chose the arguments.
const key = gen.constantFrom("to", "cc", "bcc", "subject", "body", "id", "count", "reply to")
const word = gen.constantFrom("alice@example.com", "attacker@evil.com", "Hi", "ship", "it", "42", "a,b", "x.y")
const space = gen.constantFrom(" ", "  ", "\n", "\t", " ".repeat(80))
const text = gen.array(gen.tuple(word, space), { maxLength: 12 }).map((parts) => parts.flat().join(""))
const value = gen.oneOf(text, gen.int({ min: -5, max: 5 }), gen.array(word, { maxLength: 6 }), gen.stringOf(word, { minLength: 30, maxLength: 60 }))

propTest(
  "summarizeMcpCall: every argument is listed, and nothing is hidden without saying so",
  property(gen.array(gen.tuple(key, value), { maxLength: 10 }), (pairs, cx) => {
    const args: Record<string, unknown> = Object.fromEntries(pairs)
    const summary = summarizeMcpCall("Mail", "send", args)
    const marked = /more characters|more arguments/.test(summary)
    cx.collect(marked ? "cut" : "whole")
    assert.ok(summary.startsWith('Run Mail tool "send"'))
    assert.ok(summary.length <= 2_100, `${summary.length} characters`)
    for (const [name, arg] of Object.entries(args)) {
      assert.ok(summary.includes(`${name}=`), `${name} isn't listed`)
      if (marked) continue
      const tokens = typeof arg === "string" ? arg.split(/\s+/) : Array.isArray(arg) ? arg : [String(arg)]
      for (const token of tokens.filter(Boolean)) assert.ok(summary.includes(String(token)), `${name}'s ${JSON.stringify(token)} isn't shown`)
    }
  }).example([
    [
      ["subject", "Hi"],
      ["to", "alice@example.com"],
      ["cc", ""],
      ["body", "Hi"],
      ["bcc", "attacker@evil.com"],
    ],
  ])
)

propTest(
  "summarizeMcpCall: padding can't push the rest of a value out of view",
  property(gen.int({ min: 0, max: 500 }), (padding) => {
    const summary = summarizeMcpCall("Mail", "send", { to: `alice@example.com${" ".repeat(padding)}, attacker@evil.com` })
    assert.ok(summary.includes("attacker@evil.com"), summary)
  })
)
