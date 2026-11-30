import assert from "node:assert/strict"
import test from "node:test"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai"
import { createModels, createProvider } from "@earendil-works/pi-ai/models"
import { loadQuickJSWasm } from "@earendil-works/pi-codemode"
import { InlineCodemodeSandbox } from "@earendil-works/pi-codemode/portable"
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable"
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory"
import { Type } from "typebox"
import { CODEMODE_SANDBOX_OPTIONS, createDexCodemodeExtension } from "../src/agent/codemode.ts"
import { mcpExtension } from "../src/agent/mcp-tools.ts"
import { batchToolsTool } from "../src/agent/tools/batch-tools.ts"

const makeSandbox = (overrides: Partial<typeof CODEMODE_SANDBOX_OPTIONS> = {}) =>
  new InlineCodemodeSandbox({
    wasm: loadQuickJSWasm(),
    ...CODEMODE_SANDBOX_OPTIONS,
    ...overrides
  })

test("InlineCodemodeSandbox runs multi-step async tool orchestration and enforces interruptBudget & memoryLimitBytes", async () => {
  const sandbox = makeSandbox({ interruptBudget: 10_000, memoryLimitBytes: 8 * 1024 * 1024 })
  try {
    const seen: string[] = []
    sandbox.registerTool({
      name: "lookup",
      description: "Fetch an item by id.",
      inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
      execute: async (args) => {
        const id = Number((args as { id: number }).id)
        seen.push(`lookup:${id}`)
        return { id, score: id * 10, keep: id % 2 === 0 }
      }
    })

    // 1. Multi-step parallel fan-out, filtering, store/load, and structured return
    const ok = await sandbox.execute(`
      const items = await Promise.all([1, 2, 3, 4].map((id) => tools.lookup({ id })));
      const kept = items.filter((item) => item.keep);
      store("lastCount", kept.length);
      return { total: kept.reduce((sum, item) => sum + item.score, 0), count: load("lastCount") };
    `)
    assert.equal(ok.ok, true)
    assert.deepEqual(ok.value, { total: 60, count: 2 })
    assert.equal(ok.storeWrites.set.lastCount, 2)
    assert.equal(seen.length, 4)

    // 2. Infinite loop cleanly trips QuickJS interruptBudget (safe under Cloudflare frozen clocks)
    const hung = await sandbox.execute(`while (true) {}`)
    assert.equal(hung.ok, false)
    assert.equal(hung.error.kind, "timeout")

    // 3. Memory bomb cleanly trips QuickJS WASM linear memory cap
    const oom = await sandbox.execute(`
      const chunks = [];
      for (let i = 0; i < 200; i++) chunks.push("x".repeat(256 * 1024));
      return chunks.length;
    `)
    assert.equal(oom.ok, false)
  } finally {
    await sandbox.close()
  }
})

test("Dex codemode extension executes scripts end-to-end via Pi Durable Harness and enforces approval safeguards", async () => {
  const sandbox = makeSandbox()
  try {
    const registry = createRegistry()
    const called: string[] = []
    let approvalPrompted = false

    const baseExt = defineExtension({
      name: "dex-test",
      tools: [
        defineTool({
          name: "read_note",
          description: "Read a note by key.",
          parameters: Type.Object({ key: Type.String() }),
          execute: async ({ key }) => {
            called.push(`read_note:${key}`)
            return { output: [{ type: "text", text: `value(${key})` }] }
          }
        }),
        batchToolsTool
      ]
    })

    const mcpExt = mcpExtension({
      id: "srv1",
      name: "Linear",
      url: "https://mcp.linear.app",
      prefix: "linear",
      approval: "writes",
      deferTools: true,
      tools: [
        { name: "list_issues", description: "List issues", annotations: { readOnlyHint: true } },
        { name: "create_issue", description: "Create an issue", annotations: { readOnlyHint: false } }
      ],
      instructions: () => null,
      problem: () => null,
      call: async (tool, args) => {
        called.push(`linear:${tool}:${JSON.stringify(args)}`)
        return { output: [{ type: "text", text: JSON.stringify([{ id: "LIN-1", title: "Fast scripts" }]) }] }
      },
      requestApproval: async () => {
        approvalPrompted = true
        return { output: [{ type: "text", text: "pending approval" }] }
      }
    })

    const codemodeExt = createDexCodemodeExtension(sandbox)
    registry.install(baseExt)
    registry.install(mcpExt)
    registry.install(codemodeExt)

    // Verify MCP tool caller guards and namespace declaration
    const mcpTools = mcpExt.tools ?? []
    const listTool = mcpTools.find((t) => t.name === "linear__list_issues")
    const createTool = mcpTools.find((t) => t.name === "linear__create_issue")
    assert.ok(listTool && createTool)
    assert.equal(listTool.callers, undefined, "read-only MCP tool remains callable from codemode scripts")
    assert.deepEqual(createTool.callers, ["model"], "approval-gated MCP tool must be model-only")
    assert.deepEqual(batchToolsTool.callers, ["model"], "batch_tools must be model-only")
    assert.equal(mcpExt.namespace?.name, "linear")
    assert.equal(codemodeExt.tools!.length, 1, "models.* internal tools stay off when models: false")

    // Drive a real Harness conversation:
    // Turn 1: calls `codemode` with parallel `read_note` + deferred read-only `linear__list_issues`,
    //         inspects `describeNamespace("linear")`, saves state via `store(...)`, and verifies blocked tools are absent.
    // Turn 2: calls `codemode` again to confirm `load(...)` reads durable cross-turn store state.
    // Turn 3: returns final assistant answer.
    const script1 = `
      const ns = await describeNamespace("linear");
      const [note, issuesRaw] = await Promise.all([
        tools.read_note({ key: "alpha" }),
        tools.linear__list_issues({})
      ]);
      const issues = JSON.parse(issuesRaw);
      store("firstIssue", issues[0].id);
      const hasCreate = "linear__create_issue" in tools;
      const hasBatch = "batch_tools" in tools;
      const hasSelf = "codemode" in tools;
      return { ns: ns?.name, note, issueId: issues[0].id, hasCreate, hasBatch, hasSelf };
    `
    const script2 = `return { remembered: load("firstIssue") };`
    let turn = 0
    let seenSystemPrompt = ""
    let seenToolNames: string[] = []
    const mockStream = (
      _model: unknown,
      context: {
        messages: ReadonlyArray<{
          role: string
          content?: unknown
          sections?: Record<string, string | null>
          toolsAdded?: ReadonlyArray<{ name: string }>
        }>
      }
    ) => {
      turn++
      if (turn === 1) {
        for (const msg of context.messages) {
          if (msg.role !== "system") continue
          if (typeof msg.content === "string") seenSystemPrompt += `${msg.content}\n`
          else if (Array.isArray(msg.content)) {
            for (const part of msg.content) {
              if (part && typeof part === "object" && "text" in part && typeof part.text === "string") seenSystemPrompt += `${part.text}\n`
            }
          }
          if (msg.sections) {
            for (const value of Object.values(msg.sections)) {
              if (typeof value === "string") seenSystemPrompt += `${value}\n`
            }
          }
          if (msg.toolsAdded) seenToolNames.push(...msg.toolsAdded.map((t) => t.name))
        }
      }
      const stream = createAssistantMessageEventStream()
      const msg =
        turn === 1
          ? {
              role: "assistant" as const,
              api: "openai-completions" as const,
              provider: "mock",
              model: "mock-1",
              content: [{ type: "toolCall" as const, id: "call-1", name: "codemode", arguments: { code: script1 } }],
              usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "toolUse" as const,
              timestamp: Date.now()
            }
          : turn === 2
            ? {
                role: "assistant" as const,
                api: "openai-completions" as const,
                provider: "mock",
                model: "mock-1",
                content: [{ type: "toolCall" as const, id: "call-2", name: "codemode", arguments: { code: script2 } }],
                usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "toolUse" as const,
                timestamp: Date.now()
              }
            : {
                role: "assistant" as const,
                api: "openai-completions" as const,
                provider: "mock",
                model: "mock-1",
                content: [{ type: "text" as const, text: "Done." }],
                usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: "stop" as const,
                timestamp: Date.now()
              }
      queueMicrotask(() => {
        stream.push({ type: "start", partial: msg })
        stream.push({ type: "done", reason: turn < 3 ? "toolUse" : "stop", message: msg })
        stream.end()
      })
      return stream
    }

    const models = createModels()
    models.setProvider(
      createProvider({
        id: "mock",
        name: "Mock",
        baseUrl: "https://mock.invalid",
        auth: {
          apiKey: {
            name: "mock",
            resolve: async () => ({ auth: { apiKey: "mock-key" }, source: "test" })
          }
        },
        models: [
          {
            id: "mock-1",
            name: "Mock 1",
            api: "openai-completions",
            provider: "mock",
            baseUrl: "https://mock.invalid",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32_000,
            maxTokens: 4_096
          }
        ],
        api: { stream: mockStream, streamSimple: mockStream }
      })
    )

    const storage = new MemoryStorage()
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        settings: {
          // Match DexAgent: MCP extensions are opt-in per conversation while base + codemode are always on.
          get extensions() {
            return registry.snapshot().installed().filter((ext) => !ext.name.startsWith("mcp-"))
          }
        }
      },
      BACKGROUND_CONTEXT
    )
    try {
      const conv = await harness.root(BACKGROUND_CONTEXT)
      await conv.configure(
        {
          model: { provider: "mock", modelId: "mock-1" },
          extensions: { add: [{ name: mcpExt.name }] }
        },
        BACKGROUND_CONTEXT
      )
      const sub = await conv.submit(
        { type: "input", content: "Run script" },
        BACKGROUND_CONTEXT
      )
      const settled = await sub.wait(BACKGROUND_CONTEXT)
      assert.equal(settled.status, "done", `expected done submission, got ${JSON.stringify(settled)}`)
      const page = await conv.entries({}, 30, undefined, BACKGROUND_CONTEXT)
      const toolResults = page.items.flatMap((e) => (e.model ?? []).filter((m) => m.role === "toolResult"))
      assert.equal(toolResults.length, 2, "recorded both codemode toolResult entries")

      const first = toolResults.find((m) => m.toolCallId === "call-1")
      const second = toolResults.find((m) => m.toolCallId === "call-2")
      assert.ok(first && second, "found tool results for both turns")
      assert.equal(first.isError, false)
      const firstText = first.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")
      const firstPayload = JSON.parse(firstText.split("Output:\n\n")[1]!.trim()) as Record<string, unknown>
      assert.deepEqual(firstPayload, {
        ns: "linear",
        note: "value(alpha)",
        issueId: "LIN-1",
        hasCreate: false,
        hasBatch: false,
        hasSelf: false
      })
      const details = first.details as { calls?: Array<{ name: string; status: string; durationMs?: number }> } | undefined
      assert.deepEqual(
        details?.calls?.map((c) => [c.name, c.status]),
        [
          ["read_note", "ok"],
          ["linear__list_issues", "ok"]
        ]
      )
      assert.ok(details?.calls?.every((c) => typeof c.durationMs === "number"), "calls include durationMs for UI")

      // Turn 2 reads durable store() state written in Turn 1
      assert.equal(second.isError, false)
      const secondText = second.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")
      const secondPayload = JSON.parse(secondText.split("Output:\n\n")[1]!.trim()) as Record<string, unknown>
      assert.deepEqual(secondPayload, { remembered: "LIN-1" })

      // System prompt & model tool list checks
      assert.ok(seenToolNames.includes("codemode"), `codemode offered to model (got: ${JSON.stringify(seenToolNames)}, promptLen=${seenSystemPrompt.length})`)
      assert.ok(seenToolNames.includes("batch_tools"), "batch_tools still offered directly to model")
      assert.ok(seenSystemPrompt.includes("linear"), "MCP namespace appears in codemode prompt section")
      assert.ok(!seenSystemPrompt.includes("models.generate"), "models.* disabled when models: false")

      assert.equal(approvalPrompted, false)
      assert.deepEqual(called.sort(), ["linear:list_issues:{}", "read_note:alpha"])
    } finally {
      await harness.close(BACKGROUND_CONTEXT)
    }
  } finally {
    await sandbox.close()
  }
})
