import { SvelteMap } from 'svelte/reactivity'

/**
 * Whether each thread's live turn is currently blocked on a sub-agent wait.
 *
 * Fed by the `agent:subagentWait` broadcast from main, which watches the
 * harness's tool parts, so a thread row updates even when its transcript is
 * frozen or never opened. A missing entry means main has not reported a state
 * yet, and readers may fall back to a loaded transcript.
 */
class SubagentWaitState {
  private readonly waiting = new SvelteMap<string, boolean>()

  /** True, false, or null when no live report has arrived for this thread. */
  state(threadId: string): boolean | null {
    return this.waiting.get(threadId) ?? null
  }

  apply(threadId: string, waiting: boolean): void {
    this.waiting.set(threadId, waiting)
  }

  /** Drop a thread's entry; the thread was deleted. */
  forget(threadId: string): void {
    this.waiting.delete(threadId)
  }
}

export const subagentWait = new SubagentWaitState()
