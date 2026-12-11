// Two small client guards. A generated UI's tool call runs as a write only when the parse of the code on screen says a
// Mutation alone calls it (src/client/lib/openui-calls.ts). A push subscription is reused only when it was made with
// this deployment's VAPID key (src/client/lib/push.ts). Run with `npm run test:unit`.
import assert from "node:assert/strict"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { isMutationCall, type ParsedProgram } from "../src/client/lib/openui-calls.ts"
import { sameServerKey } from "../src/client/lib/push.ts"

const tool = gen.constantFrom("app_send_message", "app_list_chats", "app_delete_chat")
const code = gen.constantFrom("a", "a\nb", "a\nb\nc")

propTest(
  "openui: a call runs as a write only for a mutation-only tool of the parse of the code on screen",
  property(
    gen.option(gen.record({ code, streaming: gen.bool(), mutationOnly: gen.array(tool, { maxLength: 3 }) })),
    gen.record({ code, streaming: gen.bool() }),
    tool,
    (parse, onScreen, name, cx) => {
      const parsed: ParsedProgram | null = parse ? { ...parse, mutationOnly: new Set(parse.mutationOnly) } : null
      const write = isMutationCall(name, parsed, onScreen)
      const current = parsed !== null && parsed.code === onScreen.code && parsed.streaming === onScreen.streaming
      cx.collect(current ? "parse of the code on screen" : "stale or no parse")
      // A Query the library runs before reporting the parse it's from (the stream's end) sees the previous parse.
      if (!current) assert.equal(write, false, "a call checked against another code's parse runs as a Query")
      else assert.equal(write, parsed.mutationOnly.has(name))
    },
  ),
)

const bytes = gen.array(gen.int({ min: 0, max: 3 }), { minLength: 0, maxLength: 4 })

propTest(
  "push: a subscription is reused only when it was made with exactly this key",
  property(bytes, bytes, (current, wanted) => {
    const same = current.length === wanted.length && current.every((byte, index) => byte === wanted[index])
    assert.equal(sameServerKey(Uint8Array.from(current).buffer, Uint8Array.from(wanted)), same)
    assert.equal(sameServerKey(null, Uint8Array.from(wanted)), false, "a browser that doesn't say which key: subscribe again")
    assert.equal(sameServerKey(undefined, Uint8Array.from(wanted)), false)
  }),
)
