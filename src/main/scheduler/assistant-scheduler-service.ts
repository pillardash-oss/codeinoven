import { Logger } from '../system/logger'
import { instanceRegistry } from '../system/instance-registry'
import type { StorageEngine } from '../storage/storage-engine'
import type { AssistantManager } from '../../lib/engines/assistant-manager'
import {
  nextRunAt,
  nextRunAtExcluding,
  previousDueAt,
  scheduleIsActive,
  type BackgroundRun,
  type BackgroundRunReason,
  type MissedRun,
  type Assistant,
  type AssistantSchedule,
  type SkippedRun,
  type Thread,
  type ThreadStatus
} from '../../lib/types'
import { MissedRunStore } from './missed-run-store'
import { AssistantSkipStore } from './assistant-skip-store'
import type { BackgroundRunLedger } from './background-run-ledger'

/** How often the scheduler checks whether a configured time has come due. */
const TICK_MS = 30_000

/**
 * A due slot this far in the past is treated as missed rather than run: it
 * covers both an app that was closed at fire time and a machine that slept
 * through it, without a burst of catch-up runs.
 */
const MISS_GRACE_MS = 2 * 60_000

/**
 * Most missed slots one catch-up pass will dispatch. A long outage can leave
 * many pending runs; firing them all at once would be a burst that hammers the
 * machine and every provider, so a pass is bounded and the rest wait for the
 * next pass.
 */
const MAX_CATCH_UP_PER_PASS = 5

/**
 * Create the fresh thread a run executes on. Every run gets its own thread, so
 * a run never lands in the task's own conversation; only an assistant's Getting
 * started thread hosts its authoring conversation.
 */
export type AssistantRunThreadFactory = (
  task: Thread,
  assistant: Assistant | null,
  automatic: boolean
) => Promise<Thread>

/** Dispatch one run onto the thread created for it. */
export type AssistantDispatch = (
  run: Thread,
  task: Thread,
  assistant: Assistant | null
) => Promise<unknown> | void

export interface AssistantSchedulerDeps {
  assistants: AssistantManager
  createRunThread: AssistantRunThreadFactory
  dispatch: AssistantDispatch
  /** Injectable clock so evaluation windows are testable. Defaults to Date.now. */
  now?: () => number
  /**
   * Notified whenever the scheduler writes run bookkeeping (last run, last
   * successful run) onto a task, so the workspace can push the fresh row to
   * every renderer without the scheduler depending on Electron.
   */
  onTaskChanged?: (task: Thread) => void
  /**
   * A dispatched run settled failed or interrupted. `post-paint-services` uses
   * this to mark the run thread unread so the durable failure is visible on the
   * next open. Optional so the scheduler stays usable without the app shell.
   */
  onRunFailed?: (runThreadId: string) => void
  /**
   * Durable record of unattended dispatches. Optional so the scheduler stays
   * usable (and testable) without the background feature.
   */
  backgroundLedger?: BackgroundRunLedger
}

/**
 * AssistantSchedulerService   the main-process clock for Assistant View.
 *
 * Fires scheduled agent runs while the app is open. Each run is dispatched
 * onto a brand-new thread linked to its task (`Thread.assistantTaskId`), so the
 * task's own conversation stays the user's and a run's transcript holds only
 * that execution. A slot the app was not open to run is recorded as a missed
 * run (never auto-run), so relaunching after an outage surfaces the miss
 * instead of dumping a burst of catch-up runs. Evaluation is bounded per tick (a
 * plain loop over the assistant tasks) and dispatch is fire-and-forget, so the
 * main process is never blocked waiting on a run.
 */
export class AssistantSchedulerService {
  private readonly missed: MissedRunStore
  private readonly skipped: AssistantSkipStore
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | null = null
  private started = false
  private startedAt = 0
  private changeListener: (() => void) | null = null
  private tickChain: Promise<void> = Promise.resolve()
  /**
   * Serialized chain of scheduled run dispatches. Ticks never overlap, and the
   * chain is what `flush` awaits, so a shutdown (and a test) can be sure every
   * dispatched run was handed to the engine before the process tears down.
   */
  private dispatchChain: Promise<void> = Promise.resolve()
  /**
   * Run-thread id -> task id for every dispatched run whose turn has not
   * settled yet. Dispatch returns once the prompt is accepted, so success is
   * only known when the session idles; the engine reports the settled run
   * thread back through `settleRun`. A run the scheduler never dispatched is
   * never stamped, so a user's own chat on a task never counts as a run.
   */
  private readonly inFlightRuns = new Map<string, string>()

  constructor(
    storage: StorageEngine,
    private readonly deps: AssistantSchedulerDeps
  ) {
    this.missed = new MissedRunStore(storage)
    this.skipped = new AssistantSkipStore(storage)
    this.now = deps.now ?? (() => Date.now())
  }

  /** Load persisted missed runs, detect app-closed misses, and arm the ticker. */
  async start(): Promise<void> {
    this.started = true
    await Promise.all([this.missed.load(), this.skipped.load()])
    this.missed.pruneSettled()
    // Drop records that predate their schedule (or whose task is gone) before
    // anything else, so a miss written by an older build cannot keep badging.
    await this.pruneStaleMisses()
    // Both startup reads go through the worker: launch already contends with
    // the checkpoint trim and the corpus sweep, and neither read may add a
    // main-thread query to that moment.
    await this.pruneStaleSkips(
      await this.deps.assistants.listAssistantClockTargetsViaWorker(),
      this.now()
    )
    this.startedAt = this.now()
    // Detect misses that happened while the app was closed before ticking, so a
    // slot that comes due only after startup is fired, not mis-recorded.
    await this.evaluateViaWorker(false)
    await this.refreshSchedule()
    this.notifyChange()
  }

  /**
   * Arm or clear the tick for the schedule as it is now.
   *
   * The tick's whole job is firing a due run or recording one that was missed,
   * and both need a task that can still come due. With none in the tree there is
   * nothing to look at, so the interval is cleared instead of querying an empty
   * schedule every thirty seconds. Assistant and task writes recompute it:
   * `assistant-handlers` calls this after every mutation that can change the
   * answer, and the schedule is re-read here rather than taken from the caller.
   */
  async refreshSchedule(): Promise<void> {
    if (!this.started) return
    const shouldRun = await this.hasTaskOnTheClock()
    if (shouldRun && this.timer === null) {
      this.timer = setInterval(() => this.tick(), TICK_MS)
    } else if (!shouldRun && this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * Whether any task is on the clock, which is the only reason the tick exists.
   *
   * A read that fails keeps the tick: a missed slot costs the user far more than
   * a tick that had nothing to do. The residency check reads the same answer from
   * outside the scheduler, to decide whether a windowless process still has a
   * reason to exist at all (`residencyReason` in `background-work-state`).
   */
  async hasTaskOnTheClock(): Promise<boolean> {
    try {
      for (const task of await this.deps.assistants.listAssistantClockTargets()) {
        if (await this.canComeDue(task)) return true
      }
      return false
    } catch (error) {
      Logger.error('Assistant schedule could not be read', error)
      return true
    }
  }

  /** Register a callback fired whenever scheduler ledger state changes. */
  attachChangeListener(callback: () => void): void {
    this.changeListener = callback
  }

  listMissedRuns(): MissedRun[] {
    return this.missed.list()
  }

  /**
   * The durable ledger of unattended runs, newest first. Read straight from the
   * ledger so the "While you were away" surface can still show a run whose own
   * thread has since been evicted or deleted.
   */
  listBackgroundRuns(): BackgroundRun[] {
    return this.deps.backgroundLedger?.list() ?? []
  }

  listSkippedRuns(): SkippedRun[] {
    return this.skipped.list()
  }

  /** Whether an assistant has any unclaimed scheduled slot left in the local day. */
  async hasRunsToday(assistantId: string): Promise<boolean> {
    const assistant = await this.deps.assistants.getAssistant(assistantId)
    if (!assistant || assistant.paused || !assistant.knowledge.trim()) return false
    const now = this.now()
    const endOfToday = new Date(now)
    endOfToday.setHours(23, 59, 59, 999)
    const tasks = await this.deps.assistants.listAssistantClockTargetsFor(assistantId)
    for (const task of tasks) {
      if ((await this.unskippedSlotsThrough(task, now, endOfToday.getTime())).length > 0)
        return true
    }
    return false
  }

  /** Skip the closest unskipped occurrence across every task in an assistant. */
  async skipNextRun(assistantId: string): Promise<SkippedRun> {
    const assistant = await this.requireSkippableAssistant(assistantId)
    const now = this.now()
    const candidates: Omit<SkippedRun, 'id'>[] = []
    for (const task of await this.deps.assistants.listAssistantClockTargetsFor(assistantId)) {
      const candidate = await this.nextUnskippedSlot(task, now)
      if (candidate) candidates.push(candidate)
    }
    const closest = candidates.sort((a, b) => a.dueAt - b.dueAt)[0]
    if (!closest) throw new Error(`No scheduled run is available to skip for ${assistant.name}.`)
    const [saved] = await this.skipped.recordMany([closest])
    if (!saved) throw new Error(`The next scheduled run for ${assistant.name} was already skipped.`)
    this.notifyChange()
    return saved
  }

  /** Skip every unclaimed scheduled occurrence remaining in the local day. */
  async skipRunsToday(assistantId: string): Promise<SkippedRun[]> {
    const assistant = await this.requireSkippableAssistant(assistantId)
    const now = this.now()
    const endOfToday = new Date(now)
    endOfToday.setHours(23, 59, 59, 999)
    const tasks = await this.deps.assistants.listAssistantClockTargetsFor(assistantId)
    const candidates: Omit<SkippedRun, 'id'>[] = []
    for (const task of tasks) {
      candidates.push(...(await this.unskippedSlotsThrough(task, now, endOfToday.getTime())))
    }
    if (candidates.length === 0) {
      throw new Error(`No scheduled runs remain today for ${assistant.name}.`)
    }
    const saved = await this.skipped.recordMany(candidates)
    if (saved.length === 0)
      throw new Error(`Today's scheduled runs for ${assistant.name} were already skipped.`)
    this.notifyChange()
    return saved
  }

  dismissMissedRun(id: string): void {
    this.missed.dismiss(id)
    this.notifyChange()
  }

  /**
   * Acknowledge one unattended run: its notification row leaves the "While you
   * were away" surface and every notification list, while the run history keeps
   * the entry as the evidence it ran. A no-op for an id the ledger does not hold
   * or already acknowledged.
   */
  dismissBackgroundRun(id: string): void {
    if (this.deps.backgroundLedger?.acknowledge(id)) this.notifyChange()
  }

  /**
   * Acknowledge several runs at once: the missed scheduled fires and the
   * unattended-run ledger entries a surface is showing.
   *
   * This is the bulk half of the notification panel's clear-all, which only owns
   * the notices. Both records live here, so the run rows are retired in one pass
   * and announced once instead of one row at a time, and the ledger keeps them as
   * history rather than deleting evidence.
   */
  dismissRuns(missedRunIds: readonly string[], backgroundRunIds: readonly string[]): void {
    const misses = this.missed.dismissMany(missedRunIds)
    const runs = this.deps.backgroundLedger?.acknowledgeMany(backgroundRunIds) ?? 0
    if (misses > 0 || runs > 0) this.notifyChange()
  }

  /**
   * Forget everything the scheduler holds for an assistant that is being removed:
   * its pending missed and skipped runs, which would otherwise remain after
   * deletion, and the in-flight run bookkeeping of its tasks.
   *
   * Nothing else needs resetting. Every tick re-reads the assistant tasks from
   * the database, so a removed task is never evaluated, fired, or recorded as
   * missed again, and a run already in flight is stopped by the deletion of its
   * run thread through the canonical thread path.
   */
  forgetAssistant(assistantId: string, removedThreadIds: readonly string[]): void {
    const threads = new Set(removedThreadIds)
    for (const [runThreadId, taskId] of this.inFlightRuns) {
      if (threads.has(taskId) || threads.has(runThreadId)) this.inFlightRuns.delete(runThreadId)
    }
    const removedMisses = this.missed.removeForAssistant(assistantId, removedThreadIds)
    const removedSkips = this.skipped.removeForAssistant(assistantId, removedThreadIds)
    if (removedMisses > 0 || removedSkips > 0) this.notifyChange()
  }

  /**
   * Run a missed schedule immediately on a fresh run thread and clear its
   * record on success. Returns the created run, or null when the task it
   * belonged to is gone (the orphan is settled so it stops badging).
   */
  async runMissedRunNow(id: string): Promise<Thread | null> {
    return this.runMissed(id, null)
  }

  /**
   * Dispatch one missed slot. `backgroundReason` is set only for the catch-up
   * pass, so an entry lands in the ledger for a run nobody watched, while the
   * user's own "Run now" stays out of it.
   */
  private async runMissed(
    id: string,
    backgroundReason: BackgroundRunReason | null
  ): Promise<Thread | null> {
    const missed = this.missed.listAll().find((entry) => entry.id === id)
    if (!missed) throw new Error(`Missed run not found: ${id}`)
    const task = (await this.deps.assistants.listAssistantClockTargets()).find(
      (entry) => entry.id === missed.threadId
    )
    if (!task) {
      // The task is gone; settle the orphan so it stops badging.
      this.missed.dismiss(id)
      this.notifyChange()
      return null
    }
    const assistant = task.assistantId
      ? await this.deps.assistants.getAssistant(task.assistantId)
      : null
    try {
      const run = await this.startRun(task, assistant, backgroundReason)
      await this.recordLastRun(task.id, missed.dueAt)
      await this.recordDispatch(task.id)
      this.missed.markRun(id)
      return run
    } finally {
      this.notifyChange()
    }
  }

  /**
   * Run one task immediately on a fresh run thread, ignoring its schedule and
   * its assistant's pause state   the manual "test this assistant" action. Fails
   * when the assistant has no knowledge yet: a run with no instructions would do
   * nothing useful, and the user is still in the authoring conversation.
   */
  async runTaskNow(task: Thread): Promise<Thread> {
    const assistant = task.assistantId
      ? await this.deps.assistants.getAssistant(task.assistantId)
      : null
    if (!assistant?.knowledge.trim()) {
      throw new Error('This assistant has no knowledge yet. Describe it to the agent first.')
    }
    const run = await this.startRun(task, assistant)
    await this.recordLastRun(task.id, this.now())
    await this.recordDispatch(task.id)
    this.notifyChange()
    return run
  }

  /**
   * Report that a dispatched run's turn settled on its run thread with a final
   * status. A `completed` turn records the last successful run on the run's task
   * and releases the run; a `failed` or `interrupted` turn releases it without a
   * success stamp; an `awaiting_approval` or `working-paused` turn is left
   * tracked, because the run is still in progress (waiting on the user or a
   * provider reset) and its eventual completion must still count. A run thread
   * the scheduler never dispatched is ignored, so a user's own chat never counts
   * as a run.
   */
  async settleRun(runThreadId: string, status: ThreadStatus): Promise<void> {
    const taskId = this.inFlightRuns.get(runThreadId)
    if (taskId === undefined) return
    if (status === 'completed') {
      this.inFlightRuns.delete(runThreadId)
      this.deps.backgroundLedger?.settle(runThreadId, { outcome: 'completed' })
      const updated = await this.deps.assistants.markTaskRunSuccess(taskId, this.now())
      if (updated) this.deps.onTaskChanged?.(updated)
      return
    }
    if (status === 'failed' || status === 'interrupted') {
      this.inFlightRuns.delete(runThreadId)
      this.deps.backgroundLedger?.settle(runThreadId, { outcome: 'failed' })
      this.deps.onRunFailed?.(runThreadId)
    }
  }

  /**
   * Run every function on the assistant's clock now, each on its own fresh
   * thread, and return the created runs in dispatch order so the panel can open
   * the first one and the sidebar can show them nested under their tasks. The
   * clock targets are the assistant's scheduled tasks, or its roundup on the
   * knowledge thread when no task is scheduled; on-demand task threads are the
   * user's own conversations and are never run by the clock.
   */
  async runNow(assistantId: string): Promise<Thread[]> {
    const assistant = await this.deps.assistants.getAssistant(assistantId)
    if (!assistant) throw new Error(`Assistant not found: ${assistantId}`)
    if (!assistant.knowledge.trim()) {
      throw new Error('This assistant has no knowledge yet. Describe it to the agent first.')
    }
    const tasks = await this.deps.assistants.listAssistantClockTargetsFor(assistantId)
    if (tasks.length === 0) throw new Error('This assistant has no task to run.')
    return Promise.all(tasks.map((task) => this.runTaskNow(task)))
  }

  /** Evaluate every scheduled task once (used by start and by tests). */
  async evaluate(allowDispatch = true): Promise<void> {
    await this.evaluateTasks(await this.readTasksForEvaluation(), allowDispatch)
  }

  /**
   * The tick's evaluation, which answers its task listing on the database
   * worker instead of the Electron main thread. The tick fires every 30
   * seconds for as long as a task is on the clock, and the sync listing held
   * the event loop for the length of the archived-subtree query on every one
   * of them; nothing about the decision needs the primary connection.
   */
  async evaluateViaWorker(allowDispatch = true): Promise<void> {
    let tasks: Thread[]
    try {
      tasks = await this.deps.assistants.listAssistantClockTargetsViaWorker()
    } catch (error) {
      Logger.error('Assistant schedule could not be read from the worker', error)
      tasks = await this.readTasksForEvaluation()
    }
    await this.evaluateTasks(tasks, allowDispatch)
  }

  /** The incumbent-only task read that opens every evaluation. */
  private async readTasksForEvaluation(): Promise<Thread[]> {
    // Scheduled work happens exactly once per config root: only the elected
    // owner evaluates schedules, so two live instances can never double-fire a
    // slot. A secondary still serves "Run now", which is user-initiated and
    // does not go through this path.
    if (!instanceRegistry.isIncumbentInstance()) return []
    return this.deps.assistants.listAssistantClockTargets()
  }

  /** One evaluation over an already-read task listing. */
  private async evaluateTasks(tasks: Thread[], allowDispatch: boolean): Promise<void> {
    if ((await this.pruneStaleSkips(tasks, this.now())) > 0) this.notifyChange()
    for (const task of tasks) {
      try {
        await this.evaluateTask(task, allowDispatch)
      } catch (error) {
        Logger.error('Assistant schedule evaluation failed', error)
      }
    }
  }

  /**
   * The soonest moment any runnable assistant task is next due, or null when
   * nothing is scheduled. Powers the background wake lead (hold the machine
   * awake near a due run) and the "next run" tooltip.
   */
  async nextDueAt(now: number): Promise<number | null> {
    let soonest: number | null = null
    for (const task of await this.deps.assistants.listAssistantClockTargets()) {
      try {
        if (await this.deps.assistants.isTaskPaused(task)) continue
        if ((await this.deps.assistants.resolveTaskKnowledge(task)).trim() === '') continue
        const schedule = await this.deps.assistants.resolveTaskSchedule(task)
        if (!scheduleIsActive(schedule)) continue
        // A slot already claimed must not be offered again, so the search starts
        // after the later of now and the task's last fire.
        const from = Math.max(now, task.lastRunAt ?? 0)
        const candidate = nextRunAtExcluding(schedule, from, this.skipped.timesForTask(task.id))
        if (candidate !== null && (soonest === null || candidate < soonest)) soonest = candidate
      } catch (error) {
        Logger.error('Assistant next-due evaluation failed', error)
      }
    }
    return soonest
  }

  /**
   * Dispatch the slots missed while the app was closed or the machine slept.
   * Runs on the owner only, in sequence and bounded per pass, and is idempotent
   * across relaunches because a recorded miss is claimed by its (thread, due)
   * identity before the run is created.
   */
  async runPendingMisses(): Promise<void> {
    if (!instanceRegistry.isIncumbentInstance()) return
    const pending = this.missed.list()
    let dispatched = 0
    for (const run of pending) {
      if (dispatched >= MAX_CATCH_UP_PER_PASS) break
      try {
        const created = await this.runMissed(run.id, 'caught-up')
        if (created) dispatched += 1
      } catch (error) {
        Logger.error('Catch-up run failed', error)
      }
    }
  }

  /**
   * Drop persisted misses that are no longer real: a slot that predates its
   * schedule's activation (the assistant or its schedule did not exist then), or
   * one whose task is gone. A schedule cannot have missed a fire that predates
   * it, so such a record is misinformation rather than a pending run.
   */
  private async pruneStaleMisses(): Promise<void> {
    const tasks = new Map(
      (await this.deps.assistants.listAssistantClockTargets()).map((task) => [task.id, task])
    )
    for (const run of this.missed.list()) {
      const task = tasks.get(run.threadId)
      if (!task) {
        this.missed.remove(run.id)
        continue
      }
      if (run.dueAt < (await this.deps.assistants.resolveTaskScheduleAnchor(task))) {
        this.missed.remove(run.id)
      }
    }
  }

  /** Await pending missed-run writes and dispatched runs (used by shutdown and tests). */
  async flush(): Promise<void> {
    await Promise.all([this.missed.flush(), this.skipped.flush()])
    await this.dispatchChain
    await this.deps.backgroundLedger?.flush()
  }

  stop(): void {
    this.started = false
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  dispose(): void {
    this.stop()
    this.changeListener = null
  }

  private tick(): void {
    // Serialize ticks: a slow tick must not overlap the next one. The worker
    // read keeps the 30-second cadence off the Electron main thread entirely.
    this.tickChain = this.tickChain
      .then(() => {
        return this.evaluateViaWorker(true)
      })
      .catch((error) => {
        Logger.error('Assistant scheduler tick failed', error)
      })
  }

  /**
   * Whether a task can still come due: not paused, with a knowledge to run, and
   * with an active schedule. The tick arms on this and clears on its absence,
   * and {@link evaluateTask} opens with the same three checks, so the clock can
   * never stop while there is work for it to look at.
   */
  private async canComeDue(task: Thread): Promise<boolean> {
    // A paused assistant keeps its tasks and knowledge but never fires.
    if (await this.deps.assistants.isTaskPaused(task)) return false
    // An assistant with no knowledge cannot run: there is nothing to fire and nothing
    // to miss until it is set up. Gating here also keeps a half-configured
    // assistant from badging a "missed run" for a slot it could never have run.
    if ((await this.deps.assistants.resolveTaskKnowledge(task)).trim() === '') return false
    return scheduleIsActive(await this.deps.assistants.resolveTaskSchedule(task))
  }

  private async evaluateTask(task: Thread, allowDispatch: boolean): Promise<void> {
    if (!(await this.canComeDue(task))) return
    const schedule = await this.deps.assistants.resolveTaskSchedule(task)
    if (!schedule) return
    const now = this.now()
    const due = previousDueAt(schedule, now)
    if (due === null) return
    // The floor is the later of the task's last fire and the moment its
    // schedule became active. A slot before the schedule existed was never
    // really due, so it is neither fired nor recorded as missed.
    const anchor = await this.deps.assistants.resolveTaskScheduleAnchor(task)
    const floor = Math.max(task.lastRunAt ?? 0, anchor)
    if (due <= floor) return

    // Keep an explicitly skipped slot out of both dispatch and missed-run
    // history without stamping it as a completed run.
    if (this.skipped.has(task.id, due)) return

    const appClosed = due < this.startedAt
    const isMissed = appClosed || now - due > MISS_GRACE_MS
    if (isMissed) {
      const before = this.missed.list().length
      this.missed.record({
        threadId: task.id,
        assistantId: task.assistantId,
        dueAt: due,
        title: task.title,
        reason: appClosed ? 'app-closed' : 'delayed'
      })
      // Claim the slot so a repeated tick cannot re-detect the same fire.
      await this.recordLastRun(task.id, due)
      if (this.missed.list().length !== before) this.notifyChange()
      return
    }

    if (!allowDispatch) return
    await this.fire(task, due)
  }

  /**
   * Dispatch one scheduled run onto a fresh thread. The slot is claimed before
   * the async run-thread creation so the next tick cannot double-fire, and the
   * work runs on a serialized chain: a slow create never blocks the ticker, and
   * a failure only logs.
   */
  private async fire(task: Thread, dueAt: number): Promise<void> {
    await this.recordLastRun(task.id, dueAt)
    this.dispatchChain = this.dispatchChain
      .then(() => this.startRun(task, undefined, 'scheduled'))
      .then(async () => {
        await this.recordDispatch(task.id)
        this.notifyChange()
      })
      .catch((error) => {
        Logger.error('Assistant scheduled run failed', error)
      })
  }

  /**
   * Create the run's thread and hand the run to the dispatcher. The run is
   * tracked against its task so a settled turn stamps the task, not the run. A
   * background reason records the dispatch in the audit ledger before anything
   * can fail, so an overnight run is never invisible.
   */
  private async startRun(
    task: Thread,
    knownAssistant?: Assistant | null,
    backgroundReason?: BackgroundRunReason | null
  ): Promise<Thread> {
    const assistant =
      knownAssistant !== undefined
        ? knownAssistant
        : task.assistantId
          ? await this.deps.assistants.getAssistant(task.assistantId)
          : null
    const run = await this.deps.createRunThread(
      task,
      assistant,
      backgroundReason !== undefined && backgroundReason !== null
    )
    if (backgroundReason && this.deps.backgroundLedger) {
      this.deps.backgroundLedger.recordStart({
        taskId: task.id,
        ...(task.assistantId ? { assistantId: task.assistantId } : {}),
        runThreadId: run.id,
        reason: backgroundReason
      })
    }
    this.inFlightRuns.set(run.id, task.id)
    try {
      await this.deps.dispatch(run, task, assistant)
    } catch (error) {
      this.inFlightRuns.delete(run.id)
      this.deps.backgroundLedger?.settle(run.id, {
        outcome: 'failed',
        errorSummary: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
    return run
  }

  /** Claim a schedule slot (fired or recorded as missed). */
  private async recordLastRun(threadId: string, at: number): Promise<void> {
    const updated = await this.deps.assistants.setTaskLastRun(threadId, at)
    this.deps.onTaskChanged?.(updated)
  }

  /** Record that a run was actually dispatched, so the panel can show it. */
  private async recordDispatch(threadId: string): Promise<void> {
    const updated = await this.deps.assistants.markTaskRunDispatched(threadId, this.now())
    if (updated) this.deps.onTaskChanged?.(updated)
  }

  private async requireSkippableAssistant(assistantId: string): Promise<Assistant> {
    const assistant = await this.deps.assistants.getAssistant(assistantId)
    if (!assistant) throw new Error(`Assistant not found: ${assistantId}`)
    if (assistant.paused)
      throw new Error(`Resume ${assistant.name} before skipping a scheduled run.`)
    if (!assistant.knowledge.trim()) {
      throw new Error(
        `${assistant.name} has no knowledge yet, so it has no scheduled runs to skip.`
      )
    }
    return assistant
  }

  /** Closest currently due (within grace) or future unskipped slot for a task. */
  private async nextUnskippedSlot(
    task: Thread,
    now: number
  ): Promise<Omit<SkippedRun, 'id'> | null> {
    if (await this.deps.assistants.isTaskPaused(task)) return null
    if ((await this.deps.assistants.resolveTaskKnowledge(task)).trim() === '') return null
    const schedule = await this.deps.assistants.resolveTaskSchedule(task)
    if (!scheduleIsActive(schedule) || !task.assistantId) return null
    const anchor = await this.deps.assistants.resolveTaskScheduleAnchor(task)
    const floor = Math.max(task.lastRunAt ?? 0, anchor)
    const skippedAt = this.skipped.timesForTask(task.id)
    const due = previousDueAt(schedule, now)
    if (due !== null && due > floor && now - due <= MISS_GRACE_MS && !skippedAt.has(due)) {
      return { taskId: task.id, assistantId: task.assistantId, dueAt: due }
    }
    const dueAt = nextRunAtExcluding(schedule, Math.max(now, floor), skippedAt)
    return dueAt === null ? null : { taskId: task.id, assistantId: task.assistantId, dueAt }
  }

  /** Every unskipped due-in-grace or future slot through the local day's end. */
  private async unskippedSlotsThrough(
    task: Thread,
    now: number,
    endOfToday: number
  ): Promise<Omit<SkippedRun, 'id'>[]> {
    if (await this.deps.assistants.isTaskPaused(task)) return []
    if ((await this.deps.assistants.resolveTaskKnowledge(task)).trim() === '') return []
    const schedule = await this.deps.assistants.resolveTaskSchedule(task)
    if (!scheduleIsActive(schedule) || !task.assistantId) return []
    const anchor = await this.deps.assistants.resolveTaskScheduleAnchor(task)
    const floor = Math.max(task.lastRunAt ?? 0, anchor)
    const skippedAt = this.skipped.timesForTask(task.id)
    const slots: Omit<SkippedRun, 'id'>[] = []
    const due = previousDueAt(schedule, now)
    const startOfToday = new Date(now).setHours(0, 0, 0, 0)
    if (
      due !== null &&
      due > floor &&
      due >= startOfToday &&
      now - due <= MISS_GRACE_MS &&
      !skippedAt.has(due)
    ) {
      slots.push({ taskId: task.id, assistantId: task.assistantId, dueAt: due })
    }

    let cursor = Math.max(now, floor)
    let candidate = nextRunAt(schedule, cursor)
    while (candidate !== null && candidate <= endOfToday) {
      if (!skippedAt.has(candidate)) {
        slots.push({ taskId: task.id, assistantId: task.assistantId, dueAt: candidate })
      }
      cursor = candidate
      candidate = nextRunAt(schedule, cursor)
    }
    return slots
  }

  /** Remove skip records whose task, assistant, schedule, or slot no longer exists. */
  private async pruneStaleSkips(tasks: readonly Thread[], now: number): Promise<number> {
    const byId = new Map(tasks.map((task) => [task.id, task]))
    const resolution = new Map<string, { schedule: AssistantSchedule | null; anchor: number }>()
    for (const task of tasks) {
      resolution.set(task.id, {
        schedule: await this.deps.assistants.resolveTaskSchedule(task),
        anchor: await this.deps.assistants.resolveTaskScheduleAnchor(task)
      })
    }
    return this.skipped.prune((run) => {
      const task = byId.get(run.taskId)
      if (!task || task.assistantId !== run.assistantId) return true
      const resolved = resolution.get(task.id)
      if (!resolved) return true
      const { schedule, anchor } = resolved
      if (!scheduleIsActive(schedule) || run.dueAt < anchor) return true
      if (nextRunAt(schedule, run.dueAt - 1) !== run.dueAt) return true
      if ((task.lastRunAt ?? 0) >= run.dueAt) return true
      const latestDue = previousDueAt(schedule, now)
      return latestDue !== null && latestDue > run.dueAt
    })
  }

  private notifyChange(): void {
    this.changeListener?.()
  }
}
