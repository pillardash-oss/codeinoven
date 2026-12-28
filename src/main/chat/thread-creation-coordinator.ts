/// <reference types="node" />
import { Logger } from '../system/logger'

/**
 * Coordinates optimistic thread creation for the renderer-facing path.
 *
 * `thread:create` returns the thread object immediately; persistence (upsert,
 * lazy capacity eviction) is finalized in the background, serialized so
 * concurrent creates never overlap their evictions. Only the send path
 * (`session:ensure`, `agent:send`) awaits finalization via `awaitReady`
 * before dispatching a prompt   typing, switching threads, and every read
 * never wait. A message sent in the window between create and finalize is
 * rendered optimistically by the renderer and queued here behind the
 * finalization before it reaches the harness.
 *
 * Optional enrichment (git branch detection) is scheduled through
 * `beginDetached`: it runs in the same serialized lane strictly after the
 * gated finalization, but is never awaited by `awaitReady`, so a slow git
 * resolve can never gate reads, sends, or hydration.
 *
 * A failed finalization is logged and `awaitReady` still resolves, so a
 * best-effort create never wedges the send path.
 *
 * `reserve` exists because the create handler has awaited work (ownership and
 * capacity reads) *before* it can schedule the gated persistence. The renderer
 * opens the thread on the click, not on the response, so a read from the freshly
 * mounted view arrives inside that window where no finalization is registered
 * yet. Reserving the id synchronously closes that window: the gate is already
 * open, so every reader waits for the create instead of reading a row that does
 * not exist yet.
 */
export class ThreadCreationCoordinator {
  private finalizing = new Map<string, Promise<void>>()
  private reservations = new Map<string, { promise: Promise<void>; release: () => void }>()
  private failed = new Set<string>()

  /**
   * Open a thread's readiness gate before any awaited work in its create runs.
   * Call this synchronously, as soon as the create is accepted; `begin` then
   * hands the reserved gate to the real finalization. Idempotent, so a repeated
   * create for the same id never stacks a second gate.
   */
  reserve(threadId: string): void {
    if (this.finalizing.has(threadId) || this.reservations.has(threadId)) return
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    this.reservations.set(threadId, { promise, release })
    this.finalizing.set(threadId, promise)
  }

  /**
   * Close a reserved gate whose create never reached `begin`   for example an
   * optimistic create rejected by its ownership check. Readers waiting on the
   * reservation resolve immediately, and `didFinalizationFail` names the real
   * cause instead of a missing-row scope error.
   */
  abandon(threadId: string): void {
    const reservation = this.reservations.get(threadId)
    if (!reservation) return
    this.reservations.delete(threadId)
    if (this.finalizing.get(threadId) === reservation.promise) this.finalizing.delete(threadId)
    this.failed.add(threadId)
    reservation.release()
  }

  /**
   * Schedule `work` to run for this thread. This is the readiness-gated lane:
   * `awaitReady` resolves only after this task for the thread has settled, and
   * every consumer (send path, `thread:get`, and thread-scoped engine reads)
   * waits on it. Keep this lane deliberately small   persist the row and
   * broadcast. Anything slow or optional (git branch detection) must move to
   * `beginDetached` so it can never gate a read.
   *
   * Finalizations are deliberately NOT serialized behind other threads: a
   * reader waiting on this thread's readiness gates its open digest, command
   * list, and first typed message, so chaining it behind another thread's
   * persistence let one slow create stall every new thread's keystrokes.
   */
  begin(threadId: string, work: () => Promise<void>, onError?: (error: unknown) => void): void {
    // Yield a full event-loop turn before starting even the worker-backed
    // preparation. This lets Electron deliver the optimistic IPC response
    // before finalization competes for main-process scheduling time.
    const run = new Promise<void>((resolve) => setImmediate(resolve)).then(work)
    this.failed.delete(threadId)
    // A reader that captured the reserved gate before this call must still wait
    // for the real persistence, so the gate settles with the finalization.
    const reservation = this.reservations.get(threadId)
    if (reservation) {
      this.reservations.delete(threadId)
      const release = (): void => reservation.release()
      void run.then(release, release)
    }
    this.finalizing.set(threadId, run)
    void run
      .catch((error) => {
        Logger.error('Thread finalization failed', { threadId, error: String(error) })
        // Remember the failure so scoped reads can report the real cause
        // without a persisted row they would otherwise surface as a
        // misleading "thread does not belong to the project".
        this.failed.add(threadId)
        onError?.(error)
      })
      .finally(() => {
        if (this.finalizing.get(threadId) === run) this.finalizing.delete(threadId)
      })
  }

  /**
   * Schedule optional post-readiness work (e.g. resolving a git branch) after
   * this thread's finalization. Unlike `begin`, this task is never awaited by
   * `awaitReady`: it runs strictly after the gated work for its own thread and
   * resolves its result purely via a later broadcast.
   * `work` receives `aborted`   true when the thread's gated finalization
   * failed, so callers can skip work that assumes a persisted row.
   *
   * It chains off this thread's own finalization only, never a shared lane:
   * git branch resolution can take tens of seconds (a lock or slow checkout),
   * and appending it to the readiness chain stalled every later thread create
   * behind it   the exact tens-of-seconds freeze new-thread typing hit.
   */
  beginDetached(
    threadId: string,
    work: (aborted: boolean) => Promise<void>,
    onError?: (error: unknown) => void
  ): void {
    // Capture the readiness outcome for the gated task. `this.finalizing` is
    // populated by `begin` synchronously, so by the time this is called the
    // gated task for the same thread is already scheduled.
    const gated = this.finalizing.get(threadId)
    const run = (
      gated !== undefined
        ? gated.then(
            () => work(false),
            () => work(true)
          )
        : work(false)
    ).catch((error) => {
      Logger.error('Detached thread finalization failed', { threadId, error: String(error) })
      onError?.(error)
    })
    void run
  }

  /** Resolve once the thread's finalization has settled (succeeded or failed). */
  async awaitReady(threadId: string): Promise<void> {
    const pending = this.finalizing.get(threadId)
    if (pending) await pending.catch(() => undefined)
  }

  /**
   * True when the thread's gated finalization ran and failed, meaning its row
   * never reached SQLite. Callers can use this to fail fast with an accurate
   * message instead of a confusing ownership/missing-row error downstream.
   */
  didFinalizationFail(threadId: string): boolean {
    return this.failed.has(threadId)
  }
}
