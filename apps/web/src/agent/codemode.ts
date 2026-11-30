import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode"
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable"

/**
 * Sandbox limits tuned for Cloudflare Durable Objects (128 MB isolate RAM, frozen synchronous clocks in production):
 * - `memoryLimitBytes`: 16 MB hard QuickJS WASM heap cap so scripts cannot OOM the agent isolate.
 * - `interruptBudget`: 100,000 QuickJS interrupt polls (~2–10 s of uninterrupted CPU on DOs) so `while (true) {}`
 *   cleanly fails with `timeout` even when production Workers freeze `Date.now()` / `performance.now()`.
 * - `timeoutMs`: 30 s default wall clock when scripts await tools (overridable via `// @options: {"timeout_ms": ...}`).
 */
export const CODEMODE_SANDBOX_OPTIONS = {
  timeoutMs: 30_000,
  memoryLimitBytes: 16 * 1024 * 1024,
  interruptBudget: 100_000
} as const

/** Token budget for inline tool declarations in the `codemode` prompt section (scripts can search the rest via `searchTools()`). */
export const CODEMODE_INLINE_BUDGET = 1_500

/**
 * Installs Pi Durable's `codemode` extension for Dex chats.
 * `models` is disabled because Dex registers chat models only (no classifier or image-generation models in `createModels()`).
 */
export const createDexCodemodeExtension = (sandbox: CodemodeSandboxBase) =>
  createCodemodeExtension({
    sandbox,
    models: false,
    inlineBudget: CODEMODE_INLINE_BUDGET
  })
