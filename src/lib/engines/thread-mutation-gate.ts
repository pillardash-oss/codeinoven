/**
 * Serializes read-modify-write mutations per thread.
 *
 * Moving thread reads onto the database worker turned every mutator's
 * "read the row, fold one field, upsert the whole row" into an async interleave.
 * Two updates to the same thread (a model pick racing the composer's initial
 * settings, a status settle racing a delete) could both read the old row and
 * write in either order, so the newer change silently reverted and a late write
 * could even resurrect a deleted thread. This gate runs one mutation per thread
 * at a time, in arrival order, and closes the thread to new mutations while a
 * deletion is in progress.
 */
export class ThreadMutationGate {
  private tails = new Map<string, Promise<void>>()
  private deleting = new Set<string>()

  private key(projectId: string, threadId: string): string {
    return `${projectId}:${threadId}`
  }

  isDeleting(projectId: string, threadId: string): boolean {
    return this.deleting.has(this.key(projectId, threadId))
  }

  /** Run one mutation after every earlier mutation of the same thread. */
  async run<T>(projectId: string, threadId: string, work: () => Promise<T>): Promise<T> {
    const key = this.key(projectId, threadId)
    if (this.deleting.has(key)) {
      throw new Error(`Thread is being deleted: ${threadId}`)
    }
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const next = previous.then(() => current)
    this.tails.set(key, next)
    await previous
    try {
      if (this.deleting.has(key)) {
        throw new Error(`Thread is being deleted: ${threadId}`)
      }
      return await work()
    } finally {
      release()
      if (this.tails.get(key) === next) this.tails.delete(key)
    }
  }

  /**
   * Run a deletion after earlier mutations, marking the thread closed before it
   * queues so no new mutation can slip in front of the row removal.
   */
  async delete<T>(projectId: string, threadId: string, work: () => Promise<T>): Promise<T> {
    const key = this.key(projectId, threadId)
    this.deleting.add(key)
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const next = previous.then(() => current)
    this.tails.set(key, next)
    await previous
    try {
      return await work()
    } finally {
      release()
      if (this.tails.get(key) === next) this.tails.delete(key)
      this.deleting.delete(key)
    }
  }
}
