/**
 * The harness-owned work a session is still waiting on.
 *
 * A harness hands work back to the session it came from rather than finishing
 * it inside the turn: Claude Code backgrounds a slow command and wakes the same
 * process when it ends, a sub-agent reports back as a new prompt, opencode keeps
 * a shell job inside its server and resumes the session. The work outlives the
 * turn that started it, so the turn's channel has to stay usable until the
 * report arrives. For Claude Code that channel is the CLI's stdin, and ending it
 * at the first result is what turned a commit's permission prompt into
 * "Stream closed": the CLI woke up to finish the job and could no longer ask.
 *
 * This registry is only the lifetime bookkeeping of that work: what is live,
 * what settled, and what is too old to still be true. Each driver keeps its own
 * instance because its items carry ids only that harness understands.
 */

/** Anything the registry keeps must say when it started, for `prune`. */
export interface BackgroundWorkEntry {
  startedAt: number
}

/**
 * What kind of work an item is, in the vocabulary both a log line and a reader
 * can use. Drivers define their own kinds; these three are the ones the app
 * knows how to describe.
 */
export type BackgroundWorkKind = 'sub-agent' | 'background-command' | 'background-job'

export class BackgroundWorkRegistry<T extends BackgroundWorkEntry> {
  /** sessionId -> item key -> entry. */
  private readonly entries = new Map<string, Map<string, T>>()

  /**
   * Record one item, or refresh the one already under the same key.
   *
   * A driver learns about the same job from several snapshots (the call, then
   * the result that names it), so a second record must not restart its clock.
   */
  record(sessionId: string, key: string, entry: T): void {
    if (!sessionId) return
    const forSession = this.entries.get(sessionId) ?? new Map<string, T>()
    const prior = forSession.get(key)
    forSession.set(key, prior ? { ...entry, startedAt: prior.startedAt } : entry)
    this.entries.set(sessionId, forSession)
  }

  /** Forget one item. Returns true when it was still live. */
  settle(sessionId: string, key: string): boolean {
    const forSession = this.entries.get(sessionId)
    if (!forSession?.delete(key)) return false
    if (forSession.size === 0) this.entries.delete(sessionId)
    return true
  }

  /**
   * Take and forget every item of a session.
   *
   * A harness wake means whatever was outstanding is what woke it, so the
   * caller needs the settled items back: they carry the pids it must stop
   * listing as running.
   */
  take(sessionId: string): T[] {
    const forSession = this.entries.get(sessionId)
    if (!forSession) return []
    this.entries.delete(sessionId)
    return [...forSession.values()]
  }

  /** Forget a session's items: it was stopped, deleted, or its process exited. */
  clearSession(sessionId: string): void {
    this.entries.delete(sessionId)
  }

  clear(): void {
    this.entries.clear()
  }

  get(sessionId: string, key: string): T | undefined {
    return this.entries.get(sessionId)?.get(key)
  }

  /** Whether this session still owes itself a report it cannot hear yet. */
  has(sessionId: string): boolean {
    return (this.entries.get(sessionId)?.size ?? 0) > 0
  }

  count(sessionId: string): number {
    return this.entries.get(sessionId)?.size ?? 0
  }

  items(sessionId: string): T[] {
    return [...(this.entries.get(sessionId)?.values() ?? [])]
  }

  keys(sessionId: string): string[] {
    return [...(this.entries.get(sessionId)?.keys() ?? [])]
  }

  /** Sessions holding work, so a caller can protect them from a reaper. */
  sessions(): string[] {
    return [...this.entries.keys()]
  }

  /**
   * Forget items older than `maxAgeMs`.
   *
   * A report that never arrives (the app was quit, the harness died anyway, the
   * command outlived the machine) must not pin a session forever. The bound
   * belongs to the caller because only it knows how long its work legitimately
   * runs.
   */
  prune(maxAgeMs: number, now = Date.now()): void {
    for (const [sessionId, forSession] of [...this.entries]) {
      for (const [key, entry] of [...forSession]) {
        if (now - entry.startedAt >= maxAgeMs) forSession.delete(key)
      }
      if (forSession.size === 0) this.entries.delete(sessionId)
    }
  }
}
