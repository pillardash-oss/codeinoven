import type { AgentPart, AgentToolState } from '../../../lib/types'
import type { OpenCodeV2BackgroundReport } from './v2-events'
import { BackgroundWorkRegistry } from '../background-work'

/**
 * One background command opencode is still running for a session.
 *
 * OpenCode backgrounds a shell call two ways: the model asks for it with
 * `background: true`, or opencode itself moves a slow foreground command to the
 * background once it passes its own timeout. Either way the call stops being
 * work the turn is waiting on   the harness says "you will be resumed
 * automatically when the command finishes" and ends the turn. The job then
 * lives in the `opencode serve` process that started it, so that process is the
 * only thing that can ever deliver the completion notification.
 */
export interface OpenCodeV2BackgroundJob {
  sessionId: string
  /** opencode's own id for the background command, when the call reported one. */
  shellId?: string
  /** The sub-agent task id, for a background delegation rather than a shell. */
  taskId?: string
  /** The command or task the job is running, for logs and diagnostics. */
  detail?: string
  /** The operating-system process opencode reported for the command. */
  pid?: number
  startedAt: number
}

/** `Command moved to the background (shell ID: sh_…).` */
const SHELL_ID = /shell ID:\s*([A-Za-z0-9_-]+)/u
/** `… (shell ID: sh_…). PID: 14255` */
const SHELL_PID = /\bPID:\s*(\d+)/u
/**
 * The finished form of the same call, as a notification writes it:
 *
 *     <background-result kind="shell" id="sh_…" state="completed" …>
 *     <shell id="sh_…" state="completed" command="…">output</shell>
 *
 * The envelope carries the id without the `shell ID:` label, so it is read here
 * too: a snapshot that proves the command finished must settle the job rather
 * than record it again. The current server wraps it in `background-result`, and
 * the older shape is still accepted because a user's own opencode install is
 * whatever they last updated to.
 */
const SHELL_ENVELOPE =
  /<(?:shell|background-result)\s[^>]*\bid="([A-Za-z0-9_-]+)"\s+state="([a-z]+)"/u

/**
 * The background work opencode still owes a completion notification for.
 *
 * This is not a scheduler: opencode resumes the session itself when a job
 * finishes. The tracker exists so the server hosting that job is never reaped
 * between the end of the turn and the notification   reaping it silently drops
 * the wake-up, which is what left background work unresolved in every thread
 * that ended waiting on it.
 */
export class OpenCodeV2BackgroundJobs {
  private readonly jobs = new BackgroundWorkRegistry<OpenCodeV2BackgroundJob>()

  /**
   * Learn from one mapped part whether it started background work.
   *
   * Called for every part snapshot, because the shell id only appears in the
   * call's output once opencode has moved it to the background.
   */
  observePart(sessionId: string, part: AgentPart, now = Date.now()): void {
    if (!sessionId) return
    if (part.type === 'tool') {
      this.observeToolPart(sessionId, part, now)
      return
    }
    if (part.type === 'subagent') {
      const activity = part.activity
      if (!activity.background) return
      const taskId = activity.providerTaskId ?? activity.childSessionId
      if (!taskId) return
      if (activity.status === 'running' || activity.status === 'pending') {
        this.jobs.record(sessionId, `task:${taskId}`, {
          sessionId,
          taskId,
          ...(activity.description ? { detail: activity.description } : {}),
          startedAt: now
        })
        return
      }
      this.jobs.settle(sessionId, `task:${taskId}`)
    }
  }

  private observeToolPart(
    sessionId: string,
    part: Extract<AgentPart, { type: 'tool' }>,
    now: number
  ): void {
    const state = part.state
    const output = state.output ?? ''
    const match = SHELL_ID.exec(output)
    const envelope = SHELL_ENVELOPE.exec(output)
    const shellId = match?.[1] ?? envelope?.[1] ?? this.reportedShellId(state.metadata)
    // A snapshot whose envelope states an outcome is the notification itself:
    // the command finished, so this job is settled, never started.
    const finishedState = envelope?.[2]
    if (shellId && finishedState !== undefined && finishedState !== 'running') {
      this.jobs.settle(sessionId, `shell:${shellId}`)
      this.jobs.settle(sessionId, `call:${part.callID}`)
      return
    }
    const asked = state.input['background'] === true
    if (!shellId && !asked) return
    const callKey = `call:${part.callID}`
    const key = shellId ? `shell:${shellId}` : callKey
    // The shell id only appears once opencode has moved the command to the
    // background, and a snapshot taken before that is keyed by the call. Merge
    // the two so one command is one job, with the start time and the command
    // it was first seen with kept.
    const prior = this.jobs.get(sessionId, callKey)
    if (shellId && prior) this.jobs.settle(sessionId, callKey)
    // A backgrounded call settles as soon as it is backgrounded, so the call's
    // own status never proves the job finished   only opencode's notification
    // does, and that arrives as a new execution on the session.
    this.jobs.record(sessionId, key, this.jobFor(prior, sessionId, shellId, state, now))
  }

  private jobFor(
    prior: OpenCodeV2BackgroundJob | undefined,
    sessionId: string,
    shellId: string | undefined,
    state: AgentToolState,
    now: number
  ): OpenCodeV2BackgroundJob {
    const command = typeof state.input['command'] === 'string' ? state.input['command'] : undefined
    const detail = command ?? prior?.detail
    const reported = SHELL_PID.exec(state.output ?? '')?.[1]
    const pid = reported === undefined ? prior?.pid : Number.parseInt(reported, 10)
    return {
      sessionId,
      ...(shellId ? { shellId } : {}),
      ...(detail ? { detail } : {}),
      ...(pid !== undefined && Number.isFinite(pid) ? { pid } : {}),
      startedAt: prior?.startedAt ?? now
    }
  }

  /** A shell id some transport reported in the call's metadata instead of its text. */
  private reportedShellId(metadata: Record<string, unknown> | undefined): string | undefined {
    const value = metadata?.['shellID'] ?? metadata?.['shellId']
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }

  /**
   * Settle the job the harness itself reported as finished.
   *
   * The server publishes that completion before it wakes the session, so this is
   * the exact statement of which job ended, and it is what keeps one finished
   * command from clearing the jobs still running beside it. The settled job is
   * returned so the caller can stop listing the pid it reported.
   */
  settleReported(
    sessionId: string,
    report: OpenCodeV2BackgroundReport
  ): OpenCodeV2BackgroundJob | undefined {
    const keys = [
      ...(report.shellId === undefined ? [] : [`shell:${report.shellId}`]),
      ...(report.taskId === undefined ? [] : [`task:${report.taskId}`])
    ]
    let settled: OpenCodeV2BackgroundJob | undefined
    for (const key of keys) {
      const job = this.jobs.get(sessionId, key)
      if (!job || !this.jobs.settle(sessionId, key)) continue
      settled = job
    }
    return settled
  }

  /**
   * Settle what one harness wake proves, and only that.
   *
   * A wake names the session and nothing else, so the proof has to come from the
   * jobs: one whose reported pid is already gone is finished, and a lone job with
   * no pid is the job the wake is about, because the server named no process to
   * check. Everything else is still running and keeps pinning its server   which
   * is the whole point of not draining the session here.
   */
  settleWoken(
    sessionId: string,
    isAlive: (pid: number) => boolean
  ): { settled: OpenCodeV2BackgroundJob[]; live: OpenCodeV2BackgroundJob[] } {
    const settled: OpenCodeV2BackgroundJob[] = []
    const survivors: Array<{ key: string; job: OpenCodeV2BackgroundJob }> = []
    for (const key of this.jobs.keys(sessionId)) {
      const job = this.jobs.get(sessionId, key)
      if (!job) continue
      if (job.pid !== undefined && !isAlive(job.pid)) {
        if (this.jobs.settle(sessionId, key)) settled.push(job)
        continue
      }
      survivors.push({ key, job })
    }
    const lone = survivors.length === 1 ? survivors[0] : undefined
    if (settled.length === 0 && lone !== undefined && lone.job.pid === undefined) {
      if (this.jobs.settle(sessionId, lone.key)) settled.push(lone.job)
    }
    return { settled, live: this.outstanding(sessionId) }
  }

  /** Drop a session's jobs: the session was deleted, stopped, or went away. */
  clearSession(sessionId: string): void {
    this.jobs.clearSession(sessionId)
  }

  clear(): void {
    this.jobs.clear()
  }

  hasOutstanding(sessionId: string): boolean {
    return this.jobs.has(sessionId)
  }

  outstanding(sessionId: string): OpenCodeV2BackgroundJob[] {
    return this.jobs.items(sessionId)
  }

  /** Sessions holding background work, so a reaper can spare their servers. */
  sessionsWithOutstanding(): string[] {
    return this.jobs.sessions()
  }

  /**
   * Forget jobs older than `maxAgeMs`.
   *
   * A job whose notification never arrives   the app was quit, the server died
   * anyway, the command outlived the machine   must not pin a session forever.
   * The bound is generous because a long build legitimately runs for a while.
   */
  prune(maxAgeMs: number, now = Date.now()): void {
    this.jobs.prune(maxAgeMs, now)
  }
}
