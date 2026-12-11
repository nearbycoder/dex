import type { VmActivity } from "~/shared/protocol"

/** How many entries the Machine page keeps, and how much of each one's output. */
export const MAX_VM_ACTIVITY = 300
export const MAX_VM_OUTPUT = 64_000

/** A live update from the agent: an entry started or finished (`dex.vm.activity`), or a running one printed more (`dex.vm.output`). */
export type VmActivityUpdate =
  | { readonly type: "activity"; readonly activity: VmActivity }
  | { readonly type: "output"; readonly id: number; readonly data: string }

const newest = (list: VmActivity[]) => (list.length > MAX_VM_ACTIVITY ? list.slice(-MAX_VM_ACTIVITY) : list)

/**
 * The log with one live update applied. Entries stay in id order (oldest first): a new one goes in by its id, a known
 * one is replaced (the agent sends the whole entry), and output is added to its entry.
 */
export function applyVmUpdate(list: ReadonlyArray<VmActivity>, update: VmActivityUpdate): VmActivity[] {
  if (update.type === "output") {
    return list.map((item) => (item.id === update.id ? { ...item, output: (item.output + update.data).slice(-MAX_VM_OUTPUT) } : item))
  }
  const { activity } = update
  const index = list.findIndex((item) => item.id === activity.id)
  if (index !== -1) return list.map((item, at) => (at === index ? activity : item))
  let at = list.length
  while (at > 0 && list[at - 1]!.id > activity.id) at--
  return newest([...list.slice(0, at), activity, ...list.slice(at)])
}

/**
 * A loaded history (the agent's newest entries, oldest first), brought up to date:
 * - `during`: the live updates that came while it loaded. The history may have some of them already; applied again in
 *   order on top, each entry ends as its latest update says, and nothing that started meanwhile is missing.
 * - `before`: the log when the load started. The agent saves a running command's output only when it finishes, so for
 *   one still running the output this page saw stream in is kept; and entries older than the history goes back stay.
 */
export function mergeVmHistory(
  history: ReadonlyArray<VmActivity>,
  before: ReadonlyArray<VmActivity>,
  during: ReadonlyArray<VmActivityUpdate>
): VmActivity[] {
  const loaded = [...history].sort((a, b) => a.id - b.id)
  const shown = new Map(before.map((item) => [item.id, item]))
  const oldest = loaded[0]?.id
  const older = oldest === undefined ? [] : before.filter((item) => item.id < oldest)
  let list = newest([
    ...older,
    ...loaded.map((item) => {
      const seen = shown.get(item.id)
      return item.status === "running" && seen?.status === "running" && seen.output.length > item.output.length ? { ...item, output: seen.output } : item
    })
  ])
  for (const update of during) list = applyVmUpdate(list, update)
  return list
}
