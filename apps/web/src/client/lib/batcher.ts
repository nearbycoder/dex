/** What a Batcher schedules with: animation frames (a hidden tab runs none), timers, and whether the tab is hidden. */
export interface BatchClock {
  frame(run: () => void): unknown
  cancelFrame(handle: unknown): void
  timer(run: () => void, ms: number): unknown
  cancelTimer(handle: unknown): void
  hidden(): boolean
}

/** The page's own clock; without animation frames (outside a browser) every push hands over at once. */
export const browserClock = (): BatchClock | null =>
  typeof requestAnimationFrame !== "function"
    ? null
    : {
        frame: (run) => requestAnimationFrame(run),
        cancelFrame: (handle) => cancelAnimationFrame(handle as number),
        timer: (run, ms) => setTimeout(run, ms),
        cancelTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        hidden: () => typeof document !== "undefined" && document.hidden
      }

/**
 * Collects items and hands them over in one batch per animation frame (streamed transcript events: one render per frame).
 * A hidden tab runs no animation frames, so there a short timer hands them over instead: a voice call in a background
 * tab still hears the reply, and nothing piles up. `flush` hands everything over at once: before any other message, and
 * when the tab is shown or hidden (a frame asked for just before it was hidden never comes).
 */
export class Batcher<T> {
  private items: T[] = []
  private frame: unknown = null
  private timer: unknown = null

  constructor(
    private readonly deliver: (batch: T[]) => void,
    private readonly clock: BatchClock | null,
    private readonly hiddenDelayMs = 50
  ) {}

  push(items: ReadonlyArray<T>) {
    for (const item of items) this.items.push(item)
    if (!this.clock) return this.flush()
    if (this.frame !== null || this.timer !== null) return
    if (this.clock.hidden()) this.timer = this.clock.timer(() => this.flush(), this.hiddenDelayMs)
    else this.frame = this.clock.frame(() => this.flush())
  }

  flush() {
    this.unschedule()
    if (!this.items.length) return
    const batch = this.items
    this.items = []
    this.deliver(batch)
  }

  /** Drops what's waiting and anything scheduled (the chat was left). */
  dispose() {
    this.unschedule()
    this.items = []
  }

  get waiting() {
    return this.items.length
  }

  private unschedule() {
    if (this.frame !== null) this.clock?.cancelFrame(this.frame)
    if (this.timer !== null) this.clock?.cancelTimer(this.timer)
    this.frame = null
    this.timer = null
  }
}
