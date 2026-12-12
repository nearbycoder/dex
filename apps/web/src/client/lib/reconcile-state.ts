import type { DexState } from "~/shared/protocol"
import { jsonEqual } from "../../shared/json-equal.ts"

export { jsonEqual }

/**
 * Reconciles an array of keyed items, reusing identical item references from `prev` and returning `prev` itself when
 * every item and its order match. Uses an O(N) zero-Map fast path when item order is unchanged.
 */
function reconcileKeyed<T>(
  prev: ReadonlyArray<T> | undefined,
  next: ReadonlyArray<T> | undefined,
  keyOf: (item: T) => string
): ReadonlyArray<T> | undefined {
  if (!next || !prev || prev === next) return next
  const n = next.length
  const pLen = prev.length
  if (pLen === 0 && n === 0) return prev
  let same = pLen === n
  let out: T[] | undefined
  let byKey: Map<string, T> | undefined
  for (let i = 0; i < n; i++) {
    const item = next[i]!
    const key = keyOf(item)
    let prior: T | undefined
    if (i < pLen && keyOf(prev[i]!) === key) {
      prior = prev[i]
    } else {
      if (!byKey) {
        byKey = new Map<string, T>()
        for (let j = 0; j < pLen; j++) byKey.set(keyOf(prev[j]!), prev[j]!)
      }
      prior = byKey.get(key)
    }
    if (prior !== undefined && jsonEqual(prior, item)) {
      if (same && prev[i] !== prior) same = false
      if (out) out[i] = prior
      else if (!same) {
        out = prev.slice(0, i)
        out.length = n
        out[i] = prior
      }
    } else {
      same = false
      if (!out) {
        out = prev.slice(0, i)
        out.length = n
      }
      out[i] = item
    }
  }
  return same ? prev : (out ?? prev.slice(0, n))
}

const byId = <T extends { readonly id: string }>(item: T) => item.id

const KEYED_SLICES: ReadonlyArray<readonly [keyof DexState, (item: never) => string]> = [
  ["sessions", byId],
  ["vms", (v: { readonly key: string }) => v.key],
  ["projects", byId],
  ["agents", byId],
  ["characters", byId],
  ["spaces", byId],
  ["voices", byId],
  ["vmHelpers", (h: { readonly chatId: string; readonly vm: number }) => `${h.chatId}:${h.vm}`],
  ["mcp", byId],
  ["skills", byId],
  ["secrets", (s: { readonly name: string }) => s.name],
  ["vpns", byId],
  ["webhooks", byId]
]

const VALUE_SLICES: ReadonlyArray<keyof DexState> = [
  "cline", "opencode", "chatgpt", "commandcode", "openrouter", "boat", "settings", "github", "push", "models"
]

/**
 * Structural sharing across `DexState` snapshots received over WebSocket (`JSON.parse` allocates fresh objects on every
 * broadcast). Preserves unchanged slice and entity references so Zustand/useSyncExternalStore selectors skip renders
 * when unrelated sessions, VMs, or settings change.
 */
export function reconcileDexState(prev: DexState | undefined, next: DexState): DexState {
  if (!prev || prev === next) return next
  const out = { ...next } as Record<string, unknown>
  const prevRec = prev as unknown as Record<string, unknown>
  const nextRec = next as unknown as Record<string, unknown>
  let changed = prev.vmConfigured !== next.vmConfigured || prev.build !== next.build
  for (let i = 0; i < KEYED_SLICES.length; i++) {
    const [k, keyOf] = KEYED_SLICES[i]!
    const prevVal = prevRec[k] as ReadonlyArray<never> | undefined
    const nextVal = nextRec[k] as ReadonlyArray<never> | undefined
    const val = reconcileKeyed(prevVal, nextVal, keyOf)
    if (val !== undefined) out[k] = val
    if (val !== prevVal) changed = true
  }
  for (let i = 0; i < VALUE_SLICES.length; i++) {
    const k = VALUE_SLICES[i]!
    const prevVal = prevRec[k]
    const nextVal = nextRec[k]
    if (nextVal !== undefined) {
      const val = jsonEqual(prevVal, nextVal) ? prevVal : nextVal
      out[k] = val
      if (val !== prevVal) changed = true
    } else if (prevVal !== undefined) {
      changed = true
    }
  }
  const pending = reconcileKeyed(prev.access.pending, next.access.pending, byId) ?? next.access.pending
  const tokens = reconcileKeyed(prev.access.tokens, next.access.tokens, byId) ?? next.access.tokens
  const audit = jsonEqual(prev.access.audit, next.access.audit) ? prev.access.audit : next.access.audit
  const access =
    pending === prev.access.pending && tokens === prev.access.tokens && audit === prev.access.audit
      ? prev.access
      : { ...next.access, pending, tokens, audit }
  out.access = access
  if (access !== prev.access) changed = true
  return changed ? (out as unknown as DexState) : prev
}
