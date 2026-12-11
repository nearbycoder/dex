import assert from "node:assert/strict"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { SdkError, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client"
import { MCPConnectionNotFoundError } from "agents/mcp/client"
import { neverReachedServer, retryUnreached } from "../src/agent/mcp-tools.ts"

// How a call to a local MCP server can go, as the MCP client reports it. Some failures happen before the server gets
// the request (nothing ran); the rest can come after the tool already acted, with only its answer lost.
const refused = (cause: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${cause} 10.0.0.2:8931`), { code: cause }) })
const http = (status: number) => new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, `Error POSTing to endpoint: ${status}`, { status, statusText: "", text: "" })
const beforeRun: Record<string, () => unknown> = {
  "no connection registered": () => new MCPConnectionNotFoundError("mcp-1"),
  "not connected": () => new SdkError(SdkErrorCode.NotConnected, "Not connected"),
  "404 unknown session": () => http(404),
  "502 nothing listening": () => http(502),
  "503 unavailable": () => http(503),
  "SSE 502": () => new Error("Error POSTing to endpoint (HTTP 502): Bad Gateway"),
  "connection refused": () => refused("ECONNREFUSED")
}
const afterRun: Record<string, () => unknown> = {
  "request timeout": () => new SdkError(SdkErrorCode.RequestTimeout, "Request timed out"),
  "connection closed": () => new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed"),
  "send failed": () => new SdkError(SdkErrorCode.SendFailed, "Send failed"),
  "504 gateway timeout": () => http(504),
  "500 server error": () => http(500),
  "SSE 500": () => new Error("Error POSTing to endpoint (HTTP 500): boom"),
  "stream dropped": () => new Error("Network connection lost."),
  "timeout": () => new DOMException("The operation timed out.", "TimeoutError"),
  "reset": () => refused("ECONNRESET")
}
const outcome = gen.constantFrom("ok", ...Object.keys(beforeRun), ...Object.keys(afterRun))

propTest(
  "retryUnreached: a tool never runs twice, and a call that never reached the server runs once it's back",
  property(gen.array(outcome, { minLength: 1, maxLength: 4 }), gen.bool(), async (outcomes, restarts, cx) => {
    let runs = 0
    let restartCalls = 0
    const attempts = [...outcomes]
    const call = async () => {
      const next = attempts.shift() ?? "ok"
      if (next in beforeRun) throw beforeRun[next]!()
      runs++ // the server got it: the tool acts, whatever happens to the answer
      if (next in afterRun) throw afterRun[next]!()
      return "result"
    }
    const restart = async () => {
      restartCalls++
      return restarts
    }
    const first = outcomes[0]!
    cx.collect(first === "ok" ? "ok" : first in beforeRun ? "unreached" : "maybe ran")
    const result = await retryUnreached(call, restart).then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )
    assert.ok(runs <= 1, `the tool ran ${runs} times for ${outcomes.join(", ")}`)
    if (first === "ok") assert.deepEqual(result, { value: "result" })
    else if (first in afterRun) assert.equal(restartCalls, 0, `restarted after "${first}", which may have run`)
    else {
      assert.equal(restartCalls, 1)
      const second = outcomes[1] ?? "ok"
      if (restarts && second === "ok") assert.deepEqual(result, { value: "result" }, `"${first}" wasn't retried once the server was back`)
      if (!restarts) assert.ok("error" in result && neverReachedServer(result.error), "a failed restart must report the original error")
    }
  })
)

propTest(
  "neverReachedServer: of the HTTP statuses, only 404, 502, and 503 mean the request wasn't handled",
  property(gen.int({ min: 100, max: 599 }), gen.constantFrom(...Object.values(SdkErrorCode).filter((code) => code.startsWith("CLIENT_HTTP_"))), (status, code) => {
    const error = new SdkHttpError(code, `Error POSTing to endpoint: ${status}`, { status, statusText: "", text: "" })
    assert.equal(neverReachedServer(error), status === 404 || status === 502 || status === 503)
  })
)

propTest(
  "neverReachedServer: of the client's own errors, only a missing connection means nothing was sent",
  property(gen.constantFrom(...Object.values(SdkErrorCode)), (code) => {
    assert.equal(neverReachedServer(new SdkError(code, "failed")), code === SdkErrorCode.NotConnected)
  })
)
