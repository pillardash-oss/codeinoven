import type { AgentPart } from '../../../lib/types'
import { Logger } from '../../system/logger'
import { isProcessAlive } from '../../system/process-ownership'
import type { AgentProcessObserver } from '../driver.interface'
import type { OpenCodeV2BackgroundReport } from './v2-events'
import { OpenCodeV2BackgroundJobs, type OpenCodeV2BackgroundJob } from './v2-background-jobs'

/**
 * The background work one opencode session is waiting on, and the app-side rows
 * that show it.
 *
 * OpenCode ends a turn as soon as it backgrounds a command, then resumes the
 * session on its own when that command finishes. The jobs are therefore the only
 * thing that knows the thread is not done, and this class is where their whole
 * lifetime lives: learning them from the tool snapshots, settling each one from
 * the completion the server publishes for it, fixing up the process rows, and
 * letting go of everything when the session or its server goes away.
 *
 * Settling is per job. The wake that follows a completion names the session and
 * nothing else, so treating a wake as "every job finished" cleared the jobs that
 * were still running, dropped their rows, and let the server be reaped under
 * them   killing the command whose notification the wake was for.
 */
export class OpenCodeV2BackgroundWork {
  private readonly jobs = new OpenCodeV2BackgroundJobs()
  /** pids already reported as running rows, so a scan is not repeated per part. */
  private readonly watchedPids = new Set<number>()

  /** Learn from one mapped part whether it started background work. */
  observePart(sessionId: string, part: AgentPart): void {
    this.jobs.observePart(sessionId, part)
  }

  /** Give every background command a row of its own in the app's process list. */
  watch(
    sessionId: string,
    projectPath: string | undefined,
    observer: AgentProcessObserver | null | undefined
  ): void {
    if (!observer || !projectPath) return
    for (const job of this.jobs.outstanding(sessionId)) {
      if (job.pid === undefined || this.watchedPids.has(job.pid)) continue
      this.watchedPids.add(job.pid)
      observer.watchProcess(
        sessionId,
        job.pid,
        job.detail ?? 'background command',
        projectPath,
        'background-command'
      )
    }
  }

  /**
   * Settle the job the server reported as finished, and drop its row.
   *
   * The report arrives before the wake, so this is what makes the wake look like
   * what it is: a session that finished a job, not a session that finished them
   * all.
   */
  settleReported(
    sessionId: string,
    report: OpenCodeV2BackgroundReport,
    observer: AgentProcessObserver | null | undefined
  ): void {
    const settled = this.jobs.settleReported(sessionId, report)
    if (!settled) return
    this.releasePid(settled, observer)
    Logger.dev('OpenCode V2 background job reported finished', {
      sessionId,
      shellId: report.shellId,
      taskId: report.taskId,
      state: report.state
    })
  }

  /**
   * Settle what a harness-initiated wake proves, and keep the rest.
   *
   * A session that starts executing with no turn of ours behind it was woken by
   * its own background work, and the jobs still listed after the completion
   * reports are the ones that are still running. They keep their rows and keep
   * pinning the server, because that server is the only thing that can ever
   * deliver their notification.
   */
  wake(
    sessionId: string,
    observer: AgentProcessObserver | null | undefined,
    isAlive: (pid: number) => boolean = isProcessAlive
  ): void {
    const { settled, live } = this.jobs.settleWoken(sessionId, isAlive)
    for (const job of settled) this.releasePid(job, observer)
    if (settled.length > 0 || live.length > 0) {
      Logger.info('Background work woke a settled OpenCode V2 session', {
        sessionId,
        settled: settled.length,
        stillRunning: live.length
      })
    }
  }

  /** Forget a session's jobs and rows: it was stopped, deleted, or lost its server. */
  release(sessionId: string, observer: AgentProcessObserver | null | undefined): void {
    for (const job of this.jobs.outstanding(sessionId)) this.releasePid(job, observer)
    this.jobs.clearSession(sessionId)
  }

  clear(): void {
    this.jobs.clear()
    this.watchedPids.clear()
  }

  /** Whether a job is still owed a completion notification. */
  hasOutstanding(sessionId: string): boolean {
    return this.jobs.hasOutstanding(sessionId)
  }

  outstanding(sessionId: string): OpenCodeV2BackgroundJob[] {
    return this.jobs.outstanding(sessionId)
  }

  /** Sessions holding jobs, for a reaper that must spare their servers. */
  sessions(): string[] {
    return this.jobs.sessionsWithOutstanding()
  }

  prune(maxAgeMs: number, now = Date.now()): void {
    this.jobs.prune(maxAgeMs, now)
  }

  private releasePid(
    job: OpenCodeV2BackgroundJob,
    observer: AgentProcessObserver | null | undefined
  ): void {
    if (job.pid === undefined) return
    this.watchedPids.delete(job.pid)
    observer?.unwatchProcess?.(job.pid)
  }
}
