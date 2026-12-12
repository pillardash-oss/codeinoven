import { SvelteMap } from 'svelte/reactivity'

/**
 * How many commands each thread's harness is still running in the background.
 *
 * A backgrounded command outlives its thread's turn, so the row reads settled
 * while a build keeps going and the harness intends to wake the thread when it
 * ends. The whole point of the count is the row: a reader scanning a list of
 * threads should see which of them has work still in flight without opening one.
 *
 * Fed by the `agent:backgroundWork` broadcast, which sends the count on every
 * change   including zero, so a window that only joined after a command started
 * still clears the mark when it finishes.
 */
class BackgroundWorkState {
  private readonly counts = new SvelteMap<string, number>()

  /** Commands still running in the background for one thread. */
  count(threadId: string): number {
    return this.counts.get(threadId) ?? 0
  }

  apply(threadId: string, count: number): void {
    if (count <= 0) {
      this.counts.delete(threadId)
      return
    }
    this.counts.set(threadId, count)
  }

  /** Drop a thread's entry: it was deleted, or its harness went away with it. */
  forget(threadId: string): void {
    this.counts.delete(threadId)
  }
}

export const backgroundWork = new BackgroundWorkState()
