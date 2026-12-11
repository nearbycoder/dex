import { useEffect } from "react"

/**
 * Work on this page that a reload would throw away and no text box shows: attachments waiting to be sent, a voice
 * call, a recording or its transcription. The quiet reload after a deploy (updates.tsx) waits while any is held.
 */
const holds = new Set<symbol>()

/** Holds off quiet reloads until the returned function is called. */
export function holdUnsaved(): () => void {
  const hold = Symbol("unsaved")
  holds.add(hold)
  return () => void holds.delete(hold)
}

export const hasUnsaved = () => holds.size > 0

/** Holds off quiet reloads while `active`. */
export function useUnsaved(active: boolean) {
  useEffect(() => (active ? holdUnsaved() : undefined), [active])
}
