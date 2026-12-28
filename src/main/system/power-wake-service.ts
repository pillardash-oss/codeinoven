import { powerSaveBlocker } from 'electron'
import type { Thread } from '../../lib/types'
import { SCHEDULED_RETRY_WAKE_WINDOW_MS } from '../../lib/provider-issue'
import { Logger } from './logger'
import { instanceRegistry } from './instance-registry'
import { ThreadRepo } from '../database/repositories/thread-repo'
import type { Database } from '../database/database'
import type { StorageEngine } from '../storage/storage-engine'
import type { RetrySchedulerService } from './retry-scheduler-service'
import { CoalescedRun } from '../../lib/coalesced-run'

/**
 * Coordinated work can briefly have no active persisted thread while control
 * passes from one action to the next. Require a stable idle snapshot before
 * releasing the wake blockers so those handoffs do not let the device sleep.
 */
const IDLE_RELEASE_DELAY_MS = 5_000

/**
 * Shortest gap between two wake evaluations while notices keep arriving.
 *
 * Every persisted thread update is a notice, and every notice used to be a
 * `countActiveViaWorker` read on the one database connection the whole app
 * shares. A provider window parks several threads at once, so a burst of
 * updates became a burst of reads queued behind each other, and everything the
 * person was doing waited behind them. The decision only depends on what the
 * thread statuses are now, so a burst needs one read, not one per notice.
 */
const WAKE_EVALUATION_COALESCE_MS = 250

/**
 * PowerWakeService   prevents the system and display from sleeping while
 * work is in progress or a scheduled auto-retry (usage/rate-limit reset) is due
 * within the shared wake window. The window itself lives in `provider-issue.ts`
 * so the renderer's working-activity badge classifies the same threshold.
 *
 * The active-thread probe is read on the database worker and cached, because a
 * `NOT EXISTS` scan over `threads` can take hundreds of milliseconds: on the
 * main thread that is a frozen UI, not a wake decision.
 */
export class PowerWakeService {
  /** Blocker that keeps the whole system (CPU) from sleeping. */
  private systemBlockerId: number | null = null
  /** Blocker that keeps the display from sleeping. */
  private displayBlockerId: number | null = null
  private releaseTimer: ReturnType<typeof setTimeout> | null = null
  private enabled = false
  private retryScheduler: RetrySchedulerService | null = null
  private readonly retryWakeWindows = new Map<string, number>()
  /** Reads the next due scheduled assistant run, or null when none is set. */
  private scheduledRunSource: (() => number | null | Promise<number | null>) | null = null
  /** Background-mode wake policy; off keeps the scheduled-run input inert. */
  private backgroundEnabled = false
  private wakeLeadMs = 0
  private maxHoldMs = 0
  /** When the machine started being held awake for an upcoming scheduled run. */
  private scheduledHoldStartedAt: number | null = null
  private backgroundTimer: ReturnType<typeof setInterval> | null = null
  /**
   * Last worker-read answer for "is any thread active".
   *
   * The probe is a `NOT EXISTS` scan over `threads`, which takes hundreds of
   * milliseconds on a large database and would freeze the UI if it ran on the
   * main thread. It is therefore read on the database worker, and the answer is
   * cached here so the synchronous re-checks (the idle release timer, a retry
   * window landing) never have to touch SQLite themselves.
   */
  private activeThread = false
  /** Serial number of the newest evaluation, so a slow one cannot win. */
  private refreshRequest = 0
  /** True once the service is torn down; in-flight reads are then dropped. */
  private stopped = false
  /** Collapses a burst of notices into one read (see the constant's comment). */
  private readonly evaluations = new CoalescedRun({
    intervalMs: WAKE_EVALUATION_COALESCE_MS,
    run: () => this.runEvaluation(false)
  })

  constructor(
    private storage: StorageEngine,
    private database: Database
  ) {}

  /** Load the persisted preference and reconcile the power-save blocker. */
  async start(): Promise<void> {
    const config = await this.storage.getConfig()
    this.enabled = config.keepAwakeWhileWorking === true
    this.stopped = false
    this.refresh()
  }

  /** Apply a config change without re-reading storage. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    this.refresh(!enabled)
  }

  /** Re-evaluate after any thread status/state change. */
  onThreadUpdate(_thread: Thread): void {
    if (this.enabled) this.refresh()
  }

  /** Re-evaluate after the pending auto-retry set changes (track/clear/fire). */
  onRetryScheduleChanged(): void {
    if (this.enabled) this.refresh()
  }

  /** Track a provider-owned retry window without taking ownership of resume. */
  onRetryWindowChanged(sessionId: string, retryAt: number | null): void {
    if (retryAt === null || !Number.isFinite(retryAt)) {
      this.retryWakeWindows.delete(sessionId)
    } else {
      this.retryWakeWindows.set(sessionId, retryAt)
    }
    if (this.enabled) this.refresh()
  }

  /** Let the service consider scheduled auto-retries when keeping the device awake. */
  attachRetryScheduler(scheduler: RetrySchedulerService): void {
    this.retryScheduler = scheduler
  }

  /** The next due scheduled assistant run, read lazily on each evaluation. */
  attachScheduledRunSource(source: (() => number | null | Promise<number | null>) | null): void {
    this.scheduledRunSource = source
    this.onScheduledRunChanged()
  }

  /**
   * Apply the background-mode wake policy. When background mode is on, the
   * machine is held awake inside the lead window before a due run, capped by
   * `maxHoldMs` so a mis-scheduled task can never pin the machine indefinitely.
   */
  setBackgroundPolicy(policy: { enabled: boolean; wakeLeadMs: number; maxHoldMs: number }): void {
    this.backgroundEnabled = policy.enabled
    this.wakeLeadMs = Math.max(0, policy.wakeLeadMs)
    this.maxHoldMs = Math.max(0, policy.maxHoldMs)
    if (this.backgroundEnabled && this.backgroundTimer === null) {
      // Re-evaluate on a slow tick so the hold arms when the lead window opens
      // even when no thread or retry event happens to fire at that moment.
      this.backgroundTimer = setInterval(() => this.onScheduledRunChanged(), 30_000)
      this.backgroundTimer.unref?.()
    } else if (!this.backgroundEnabled && this.backgroundTimer !== null) {
      clearInterval(this.backgroundTimer)
      this.backgroundTimer = null
      this.scheduledHoldStartedAt = null
    }
    if (this.enabled) this.refresh()
  }

  /** Re-evaluate after the next scheduled run moved (fired, rescheduled, removed). */
  onScheduledRunChanged(): void {
    if (this.enabled) this.refresh()
  }

  /** Release the blocker on shutdown. */
  stop(): void {
    this.stopped = true
    this.evaluations.cancel()
    this.cancelScheduledRelease()
    this.retryWakeWindows.clear()
    if (this.backgroundTimer !== null) {
      clearInterval(this.backgroundTimer)
      this.backgroundTimer = null
    }
    this.scheduledHoldStartedAt = null
    this.release()
  }

  /**
   * Re-evaluate, reading the active-thread probe on the database worker.
   *
   * Only the newest evaluation applies its decision, so a burst of thread
   * updates (or one slow read landing after a newer one) can never leave the
   * blockers in a state an older read described. The notices themselves are
   * coalesced, so a burst is one read: the first notice after a quiet spell runs
   * at once and the rest collapse into a trailing run.
   */
  private refresh(releaseImmediately = false): void {
    if (releaseImmediately) {
      // Turning the feature off must release now, not after a coalescing window.
      this.evaluations.cancel()
      this.runEvaluation(true)
      return
    }
    this.evaluations.request()
  }

  private runEvaluation(releaseImmediately: boolean): void {
    const request = ++this.refreshRequest
    void this.applyWakeState(request, releaseImmediately).catch((error: unknown) => {
      Logger.error('Power wake: evaluation failed (non-fatal)', error)
    })
  }

  private async applyWakeState(request: number, releaseImmediately: boolean): Promise<void> {
    const activeThread = this.enabled ? await this.readActiveThread() : false
    if (this.stopped || request !== this.refreshRequest) return
    this.activeThread = activeThread

    if (await this.shouldKeepAwake()) {
      this.cancelScheduledRelease()
      this.acquire()
      return
    }

    if (releaseImmediately) {
      this.cancelScheduledRelease()
      this.release()
      return
    }

    this.scheduleRelease()
  }

  private async shouldKeepAwake(): Promise<boolean> {
    return (
      this.enabled &&
      (this.hasActiveThread() || this.hasScheduledRetry() || (await this.isScheduledRunImminent()))
    )
  }

  /**
   * True when a scheduled assistant run is due inside the background wake lead.
   * Owner-only, and bounded by `maxHoldMs` so an imminent-looking task cannot
   * keep the machine awake forever: past the cap the hold is dropped and the
   * slot is caught up on the next wake instead.
   */
  private async isScheduledRunImminent(): Promise<boolean> {
    if (!this.backgroundEnabled || !this.scheduledRunSource) return false
    if (!instanceRegistry.isIncumbentInstance()) return false
    let due: number | null
    try {
      due = await this.scheduledRunSource()
    } catch (error) {
      Logger.error('Power wake: could not read the next scheduled run', error)
      return false
    }
    if (due === null) {
      this.scheduledHoldStartedAt = null
      return false
    }
    const now = Date.now()
    if (
      this.scheduledHoldStartedAt !== null &&
      now - this.scheduledHoldStartedAt > this.maxHoldMs
    ) {
      return false
    }
    if (due - now <= this.wakeLeadMs) {
      this.scheduledHoldStartedAt ??= now
      return true
    }
    // The run moved out of the lead window (or was rescheduled): stop counting
    // the current hold so the next approach gets a full cap.
    this.scheduledHoldStartedAt = null
    return false
  }

  /**
   * True when a pending auto-resume will fire within the keep-awake window  
   * the app can retry it unattended, so the device must not sleep through it.
   */
  private hasScheduledRetry(): boolean {
    const deadline = Date.now() + SCHEDULED_RETRY_WAKE_WINDOW_MS
    for (const [sessionId, retryAt] of this.retryWakeWindows) {
      if (retryAt <= Date.now() - IDLE_RELEASE_DELAY_MS) {
        this.retryWakeWindows.delete(sessionId)
        continue
      }
      if (retryAt <= deadline) return true
    }
    return this.retryScheduler?.hasPendingRetryBefore(deadline) ?? false
  }

  private acquire(): void {
    if (this.systemBlockerId === null) {
      // 'prevent-app-suspension' keeps the whole system awake (the CPU does not
      // go to sleep); 'prevent-display-sleep' separately keeps the screen on.
      // Using only the display blocker lets the system sleep timer still fire,
      // which is exactly the bug this fix addresses.
      this.systemBlockerId = powerSaveBlocker.start('prevent-app-suspension')
      this.displayBlockerId = powerSaveBlocker.start('prevent-display-sleep')
      Logger.info('Power wake: preventing system + display sleep')
    }
  }

  private scheduleRelease(): void {
    if (this.systemBlockerId === null || this.releaseTimer !== null) return

    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null
      void this.shouldKeepAwake()
        .then((keepAwake) => {
          if (!keepAwake) this.release()
        })
        .catch((error: unknown) => {
          Logger.error('Power wake: evaluation failed (non-fatal)', error)
        })
    }, IDLE_RELEASE_DELAY_MS)
    this.releaseTimer.unref()
  }

  private cancelScheduledRelease(): void {
    if (this.releaseTimer === null) return
    clearTimeout(this.releaseTimer)
    this.releaseTimer = null
  }

  /** The cached answer from the last worker read; see {@link activeThread}. */
  private hasActiveThread(): boolean {
    return this.activeThread
  }

  /**
   * Whether any non-archived thread is mid-run, read on the database worker.
   * A failed read answers "no", exactly as the previous main-thread probe did.
   */
  private async readActiveThread(): Promise<boolean> {
    if (!this.database.isOpen()) return false
    try {
      return (await new ThreadRepo(this.database).countActiveViaWorker()) > 0
    } catch (error) {
      Logger.error('Power wake: could not query active threads', error)
      return false
    }
  }

  private release(): void {
    const wasBlocking = this.systemBlockerId !== null || this.displayBlockerId !== null
    if (this.systemBlockerId !== null) {
      powerSaveBlocker.stop(this.systemBlockerId)
      this.systemBlockerId = null
    }
    if (this.displayBlockerId !== null) {
      powerSaveBlocker.stop(this.displayBlockerId)
      this.displayBlockerId = null
    }
    if (wasBlocking) Logger.info('Power wake: system + display sleep re-enabled')
  }
}
