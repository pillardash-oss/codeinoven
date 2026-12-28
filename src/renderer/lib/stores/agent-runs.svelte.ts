/**
 * Navigation-safe store for active agent runs and working-trace state.
 *
 * Keeps the "agent is working" flag and the current turn's walking-trace open
 * state keyed by thread, so switching away and back does not lose the trace.
 */

import { SvelteMap } from 'svelte/reactivity'

export type AgentRunActivity = 'session' | 'brainstorm_report'

/** Extra context for a background activity, e.g. which Brainstorm document
 *  phase is running so the UI can label it precisely. */
export interface AgentRunActivityDetail {
  phase: 'create' | 'refresh'
  version?: number
}

interface AgentRunEntry {
  /** True while the agent is processing the current turn. */
  busy: boolean
  /** The operation currently keeping the thread busy. */
  activity: AgentRunActivity
  /** Optional detail for the active background operation. */
  activityDetail: AgentRunActivityDetail | null
  /** True once live session activity has confirmed the run (vs an optimistic
   *  restore from a persisted in-flight status). The working trace is only ever
   *  expanded from a live-confirmed run so a stale DB status can't flash it
   *  open before the live session settles. */
  live: boolean
  /** When the current busy run started, used for the live working timer. */
  busySince: number | null
  /** When this thread last parked on a provider wait. A run start older than
   *  this belongs to the parked attempt, never to the run that resumed it. */
  parkedAt: number | null
  /** User message ID that started the current turn; used as the trace key. */
  currentTurnUserMessageId: string | null
  /** The prompt this run was last working on, kept across the idle blips a
   *  harness reports between steps.
   *
   *  A harness goes idle when a tool call finishes and busy again for the next
   *  one, and every idle clears `currentTurnUserMessageId`. Without this, the
   *  next part read as a brand-new turn, and a new turn resets the trace's fold
   *  state   which closed the trace   and the tool call expanded inside it   once
   *  per step for a reader who was inspecting it. */
  lastTurnUserMessageId: string | null
  /** Whether the working trace is currently open. */
  traceOpen: boolean
  /** Provider retry deadline (epoch ms) while this thread waits on a
   *  usage/rate-limit reset; null when the thread is not scheduled to retry. */
  retryAt: number | null
  /** Whether the user explicitly opened the trace (vs auto-opened by busy state). */
  traceUserOpened: boolean
  /** True once the user explicitly folded the trace this turn. A folded trace
   *  stays folded across remounts (a window re-bound, "Load earlier messages")
   *  instead of being force-opened again by the busy state. */
  traceUserFolded: boolean
  /** True once a settled turn has closed its trace on its own. The close
   *  happens once per turn, so a trace the reader watched and opened DURING the
   *  work still folds when the answer lands; only an open from after that close
   *  is theirs to keep. */
  traceAutoClosed: boolean
  /** When the last busy → idle transition happened, used by the thread row
   *  badge for "last action wins" ordering against side-chat unread marks. */
  settledAt: number
  /** When a locally submitted turn started waiting for its harness to confirm
   *  it, or null once a live session has. A turn dispatched here is busy before
   *  any session reports it: binding a harness session, releasing the one a
   *  provider or harness switch orphaned, and spawning the new runtime all
   *  happen first. The persisted row still carries the previous turn's settled
   *  status during that window, so the settle repair must not read it as this
   *  turn ending. */
  awaitingDispatchSince: number | null
}

/** How long an unconfirmed dispatch may suppress the persisted settle repair.
 *  Bounds the window in case a send dies without any event reaching this
 *  window: a real harness start confirms in well under this. */
const DISPATCH_CONFIRM_WINDOW_MS = 120_000

/**
 * How long a run-state change must hold before the presentation follows it.
 *
 * Some harnesses report a working blip and settle within the same tick while
 * they start, retry, or rotate a checkpoint. Rendering every blip moved the row
 * between headings, mounted and unmounted the working trace, and shifted the
 * conversation on each edge. Both edges wait out this short debounce, so only
 * work that is still running after it is drawn as working, and a real finish
 * still clears promptly.
 */
export const RUN_PRESENTATION_DEBOUNCE_MS = 250

function threadKey(projectId: string, threadId: string): string {
  return `${projectId}:${threadId}`
}

class AgentRunsStore {
  #runs = new Map<string, AgentRunEntry>()
  /** Presentation-only busy flags, debounced on both edges. */
  #visibleBusy = new SvelteMap<string, boolean>()
  #busyTimers = new Map<string, ReturnType<typeof setTimeout>>()

  /** Reactive cache keyed by `projectId:threadId`. */
  runs = $state(new Map<string, AgentRunEntry>())

  private entry(projectId: string, threadId: string): AgentRunEntry {
    const key = threadKey(projectId, threadId)
    let entry = this.#runs.get(key)
    if (!entry) {
      entry = {
        busy: false,
        activity: 'session',
        activityDetail: null,
        live: false,
        busySince: null,
        parkedAt: null,
        currentTurnUserMessageId: null,
        lastTurnUserMessageId: null,
        traceOpen: false,
        retryAt: null,
        traceUserOpened: false,
        traceUserFolded: false,
        traceAutoClosed: false,
        settledAt: 0,
        awaitingDispatchSince: null
      }
      this.#runs.set(key, entry)
      this.runs = new Map(this.#runs)
    }
    return entry
  }

  /**
   * Mark a locally submitted turn as dispatched but not yet confirmed by any
   * live session. Called right after the optimistic `setBusy` of a send, and
   * cleared by the first live run state (or by the run settling), so a
   * `thread:updated` broadcast that only announces a new session binding cannot
   * be mistaken for the turn finishing.
   */
  beginDispatch(projectId: string, threadId: string): void {
    const entry = this.entry(projectId, threadId)
    if (entry.awaitingDispatchSince !== null) return
    entry.awaitingDispatchSince = Date.now()
    this.#notify()
  }

  /** Whether a locally submitted turn is still waiting for its first live run
   *  state, inside the bounded confirmation window. */
  isAwaitingDispatch(projectId: string, threadId: string, now = Date.now()): boolean {
    const since = this.runs.get(threadKey(projectId, threadId))?.awaitingDispatchSince ?? null
    return since !== null && now - since < DISPATCH_CONFIRM_WINDOW_MS
  }

  /** True while the agent is processing a turn for this thread. */
  isBusy(projectId: string, threadId: string): boolean {
    return this.runs.get(threadKey(projectId, threadId))?.busy ?? false
  }

  /**
   * Busy state as UI surfaces should draw it: a run-state change has to survive
   * {@link RUN_PRESENTATION_DEBOUNCE_MS} before the row, header or trace follows.
   * Logic that decides whether to send, steer or settle keeps reading the raw
   * {@link isBusy} above.
   */
  isVisiblyBusy(projectId: string, threadId: string): boolean {
    return this.#visibleBusy.get(threadKey(projectId, threadId)) ?? false
  }

  /** The active operation as UI surfaces should draw it, under the same debounce. */
  visibleActivity(projectId: string, threadId: string): AgentRunActivity | null {
    const key = threadKey(projectId, threadId)
    if (!this.#visibleBusy.get(key)) return null
    return this.runs.get(key)?.activity ?? null
  }

  /** Detail for the active background operation, under the same debounce. */
  visibleActivityDetail(projectId: string, threadId: string): AgentRunActivityDetail | null {
    const key = threadKey(projectId, threadId)
    if (!this.#visibleBusy.get(key)) return null
    return this.runs.get(key)?.activityDetail ?? null
  }

  /** The active operation, used when the conversation needs a more specific indicator. */
  activity(projectId: string, threadId: string): AgentRunActivity | null {
    const entry = this.runs.get(threadKey(projectId, threadId))
    return entry?.busy ? entry.activity : null
  }

  /** Detail for the active background operation, when present. */
  activityDetail(projectId: string, threadId: string): AgentRunActivityDetail | null {
    const entry = this.runs.get(threadKey(projectId, threadId))
    return entry?.busy ? (entry.activityDetail ?? null) : null
  }

  /** Scheduled provider retry deadline for this thread, or null when none. */
  retryAt(projectId: string, threadId: string): number | null {
    return this.runs.get(threadKey(projectId, threadId))?.retryAt ?? null
  }

  /** Record (or clear) the scheduled provider retry deadline for this thread. */
  setRetryAt(projectId: string, threadId: string, retryAt: number | null): void {
    const entry = this.entry(projectId, threadId)
    if (entry.retryAt === retryAt) return
    entry.retryAt = retryAt
    this.#notify()
  }

  /** Whether any tracked thread currently carries a provider retry deadline. */
  get hasPendingRetry(): boolean {
    for (const entry of this.runs.values()) {
      if (typeof entry.retryAt === 'number') return true
    }
    return false
  }

  /** True only while the interactive harness session owns the busy state. */
  isConversationBusy(projectId: string, threadId: string): boolean {
    const entry = this.runs.get(threadKey(projectId, threadId))
    return entry?.busy === true && entry.activity === 'session'
  }

  /** Conversation busy as UI surfaces draw it, under the presentation debounce. */
  isConversationVisiblyBusy(projectId: string, threadId: string): boolean {
    return this.isVisiblyBusy(projectId, threadId) && this.isConversationBusy(projectId, threadId)
  }

  /** Whether this thread's run state has been settled by a live session check
   *  (a ThreadView mounted for it and its live status was observed, or its
   *  session streamed activity). Once settled, `isBusy` is authoritative and a
   *  stale persisted `planning`/`executing` status must not keep the working
   *  UI (row spinner, header indicator) alive. */
  hasSettled(projectId: string, threadId: string): boolean {
    return this.runs.has(threadKey(projectId, threadId))
  }

  /** ID of the user message that started the current turn, if any. */
  currentTurnUserMessageId(projectId: string, threadId: string): string | null {
    return this.runs.get(threadKey(projectId, threadId))?.currentTurnUserMessageId ?? null
  }

  /** Whether the current run has been confirmed by live session activity. */
  isLiveBusy(projectId: string, threadId: string): boolean {
    return this.runs.get(threadKey(projectId, threadId))?.live ?? false
  }

  /** When the current busy run started, or undefined when idle. */
  busySince(projectId: string, threadId: string): number | undefined {
    return this.runs.get(threadKey(projectId, threadId))?.busySince ?? undefined
  }

  /** When the last busy → idle transition happened for this thread, or 0 when
   *  the thread has never settled a run in this window. Used by the thread
   *  row badge for "last action wins" ordering against side-chat unread
   *  marks (see temporaryChatUnread.lastUnreadAt). */
  settledAt(projectId: string, threadId: string): number {
    return this.runs.get(threadKey(projectId, threadId))?.settledAt ?? 0
  }

  /** Whether the working trace is open for the current turn. */
  isTraceOpen(projectId: string, threadId: string): boolean {
    return this.runs.get(threadKey(projectId, threadId))?.traceOpen ?? false
  }

  /** Whether the user explicitly opened the trace. */
  isTraceUserOpened(projectId: string, threadId: string): boolean {
    return this.runs.get(threadKey(projectId, threadId))?.traceUserOpened ?? false
  }

  /** Whether the user explicitly folded the current turn's trace. */
  isTraceUserFolded(projectId: string, threadId: string): boolean {
    return this.runs.get(threadKey(projectId, threadId))?.traceUserFolded ?? false
  }

  /**
   * Mark a run as active. If a new turn is starting, resets trace state and
   * records the user message ID that owns the turn.
   *
   * `live` distinguishes a run confirmed by live session activity from an
   * optimistic restore off a persisted in-flight status; only live runs may
   * expand the working trace. `openTrace` controls whether becoming busy
   * auto-opens the trace (optimistic restores keep it closed until live
   * activity confirms the run).
   */
  setBusy(
    projectId: string,
    threadId: string,
    busy: boolean,
    turnUserMessageId?: string,
    startedAt?: number,
    live = true,
    openTrace = true,
    activity: AgentRunActivity = 'session',
    detail?: AgentRunActivityDetail
  ): void {
    const entry = this.entry(projectId, threadId)
    const previousBusy = entry.busy
    const previousActivity = entry.activity
    const previousActivityDetail = entry.activityDetail
    const previousLive = entry.live
    const previousBusySince = entry.busySince
    const previousTurnUserMessageId = entry.currentTurnUserMessageId
    const previousTraceOpen = entry.traceOpen
    const previousTraceUserOpened = entry.traceUserOpened
    const previousTraceUserFolded = entry.traceUserFolded
    const wasBusy = entry.busy
    const turnOwner = entry.currentTurnUserMessageId ?? entry.lastTurnUserMessageId
    const isNewTurn = busy && turnUserMessageId !== undefined && turnUserMessageId !== turnOwner
    // A start time older than the last park is the run that was parked, not the
    // run that just resumed it. Honoring it is what kept a retried turn on the
    // parked attempt's clock, so its trace read minutes of work with no steps.
    const runStart =
      startedAt !== undefined && startedAt > 0 && startedAt >= (entry.parkedAt ?? 0)
        ? startedAt
        : undefined
    if (busy) {
      if (!wasBusy || isNewTurn) {
        entry.busySince = runStart ?? Date.now()
      } else if (runStart !== undefined) {
        entry.busySince = Math.min(entry.busySince ?? runStart, runStart)
      }
    }
    // A live run state is the confirmation an unconfirmed dispatch was waiting
    // for: from here the persisted row and this entry agree about the turn.
    if (busy && live) entry.awaitingDispatchSince = null
    entry.busy = busy
    if (busy) entry.activity = activity
    if (busy) entry.live = live
    if (busy && detail) entry.activityDetail = detail
    if (!busy) entry.activityDetail = null

    if (busy && turnUserMessageId !== undefined) {
      entry.lastTurnUserMessageId = turnUserMessageId
    }

    if (isNewTurn && turnUserMessageId) {
      entry.currentTurnUserMessageId = turnUserMessageId
      entry.traceOpen = false
      entry.traceUserOpened = false
      entry.traceUserFolded = false
      entry.traceAutoClosed = false
    }

    // Auto-open the trace when a new turn starts; auto-close when it ends
    // unless the user explicitly opened it. A fold is the reader's: a trace they
    // folded is never force-opened again inside the same turn, so a run that
    // goes quiet and resumes (a retry, a steer) cannot reopen work they closed.
    // The line under the trace reports the work in progress while it stays
    // folded, which is exactly the state this keeps.
    if (busy && (!wasBusy || isNewTurn)) {
      if (openTrace && !entry.traceUserFolded) entry.traceOpen = true
    } else if (busy && live && !previousLive) {
      // A run restored from a persisted snapshot starts folded, because nothing
      // confirmed it yet. The first live activity is that confirmation: the turn
      // is demonstrably being worked on now, so its trace opens like any other
      // running turn's would, unless the reader folded it themselves. Leaving it
      // shut is what kept a running turn showing only its closed header: no orb,
      // no steps, and no way to tell it apart from a finished trace.
      if (openTrace && !entry.traceUserFolded) entry.traceOpen = true
    } else if (!busy) {
      this.foldSettledTrace(entry)
    }

    if (
      entry.busy !== previousBusy ||
      entry.activity !== previousActivity ||
      entry.activityDetail !== previousActivityDetail ||
      entry.live !== previousLive ||
      entry.busySince !== previousBusySince ||
      entry.currentTurnUserMessageId !== previousTurnUserMessageId ||
      entry.traceOpen !== previousTraceOpen ||
      entry.traceUserOpened !== previousTraceUserOpened ||
      entry.traceUserFolded !== previousTraceUserFolded
    ) {
      this.#notify()
    }
  }

  /**
   * Fold the trace a settled turn left open.
   *
   * Work that finished shows its answer, so the log closes by itself once and
   * stays closed. That close is the default, never the reader's choice: a trace
   * the reader opened themselves while the work was still running stays open
   * when the work ends, because they are in the middle of reading the steps and
   * a decision of theirs is not the app's to undo. Only the visit's own open is
   * forgotten when they leave the thread (`resetTraceView`).
   *
   * A trace the reader never opened closes once on the first settle.
   */
  private foldSettledTrace(entry: AgentRunEntry): void {
    // The reader asked for this trace. Adding the turn's last work and its
    // answer must not slam it shut under them.
    if (entry.traceUserOpened) return
    if (!entry.traceAutoClosed) {
      entry.traceOpen = false
      entry.traceAutoClosed = true
      entry.traceUserOpened = false
      return
    }
    if (!entry.traceUserOpened) entry.traceOpen = false
  }

  /** Mark a non-conversation workflow operation as active without opening the prior turn trace. */
  setBackgroundBusy(
    projectId: string,
    threadId: string,
    activity: Exclude<AgentRunActivity, 'session'>,
    startedAt?: number,
    detail?: AgentRunActivityDetail
  ): void {
    this.setBusy(projectId, threadId, true, undefined, startedAt, false, false, activity, detail)
  }

  /** Clear a background operation only when it still owns the thread's busy state. */
  completeBackground(
    projectId: string,
    threadId: string,
    activity: Exclude<AgentRunActivity, 'session'>
  ): void {
    const entry = this.runs.get(threadKey(projectId, threadId))
    if (!entry?.busy || entry.activity !== activity) return
    this.setIdle(projectId, threadId)
  }

  /** Clear an interactive session only when a later background workflow has not taken ownership. */
  completeSession(projectId: string, threadId: string): void {
    const entry = this.runs.get(threadKey(projectId, threadId))
    if (entry?.busy && entry.activity !== 'session') return
    this.setIdle(projectId, threadId)
  }

  /** Toggle the working trace open/closed state, recording user intent.
   *  `userFolded` marks an explicit fold so a remount cannot force it back open. */
  setTraceOpen(
    projectId: string,
    threadId: string,
    open: boolean,
    userOpened: boolean,
    userFolded: boolean
  ): void {
    const existed = this.runs.has(threadKey(projectId, threadId))
    const entry = this.entry(projectId, threadId)
    // A trace that reports the fold it already has is not a change. Notifying
    // anyway re-runs every reader of this store, which a trace that re-reports
    // its state on each render (a controlled fold the owner keeps answering)
    // turns into an endless render loop.
    if (
      existed &&
      entry.traceOpen === open &&
      entry.traceUserOpened === userOpened &&
      entry.traceUserFolded === userFolded
    ) {
      return
    }
    entry.traceOpen = open
    entry.traceUserOpened = userOpened
    entry.traceUserFolded = userFolded
    this.#notify()
  }

  /**
   * Forget the trace state a settled visit left behind.
   *
   * Opening a trace is a gesture inside one visit, not a preference: a settled
   * thread must never come back with an old turn's trace expanded, so every
   * mount of a thread view starts from the fold the turn itself asks for.
   *
   * A run that is still live is the exception, and it is why this guard exists.
   * Clearing its trace does not lose the fold for a later frame: the mount path
   * only resets a run state that is not live, so a live run stays busy, and
   * `setBusy` opens the trace only on the transition *into* a turn. A trace
   * folded here therefore never re-opens while the turn keeps working, which is
   * how leaving a working thread and coming back to it closed live work.
   */
  resetTraceView(projectId: string, threadId: string): void {
    const entry = this.runs.get(threadKey(projectId, threadId))
    if (!entry) return
    if (entry.busy && entry.live) return
    if (
      !entry.traceOpen &&
      !entry.traceUserOpened &&
      !entry.traceUserFolded &&
      !entry.traceAutoClosed
    )
      return
    entry.traceOpen = false
    entry.traceUserOpened = false
    entry.traceUserFolded = false
    entry.traceAutoClosed = false
    this.#notify()
  }

  /**
   * A session parked on a provider wait (a reset window, or a connection the
   * device lost) is not working: no work is being produced, and its harness
   * session reports `waiting` until it is admitted again. End the live run so
   * the conversation shows its waiting card instead of a live trace ticking
   * over zero steps, and keep the retry deadline on the entry so the surfaces
   * that schedule and order retries still read it. `parkedAt` invalidates the
   * parked attempt's start time, so the clock restarts when the retry fires.
   */
  setWaiting(projectId: string, threadId: string, retryAt: number | null): void {
    const entry = this.entry(projectId, threadId)
    const previousBusy = entry.busy
    const previousActivity = entry.activity
    const previousActivityDetail = entry.activityDetail
    const previousLive = entry.live
    const previousBusySince = entry.busySince
    const previousTurnUserMessageId = entry.currentTurnUserMessageId
    const previousTraceOpen = entry.traceOpen
    const previousRetryAt = entry.retryAt
    const previousParkedAt = entry.parkedAt
    // The park transition is the first waiting status after a run: later ones
    // keep it, so the deadline clock cannot drift on repeated statuses.
    entry.parkedAt = previousBusy || previousParkedAt === null ? Date.now() : previousParkedAt
    // A background workflow (a Brainstorm report refresh) owns the busy state
    // when it runs, so parking the session must not clear work that is still
    // live.
    if (entry.busy && entry.activity !== 'session') {
      entry.retryAt = retryAt
      if (entry.retryAt !== previousRetryAt) this.#notify()
      return
    }
    if (previousBusy) entry.settledAt = Date.now()
    entry.awaitingDispatchSince = null
    entry.busy = false
    entry.activity = 'session'
    entry.activityDetail = null
    entry.live = false
    entry.busySince = null
    if (entry.currentTurnUserMessageId !== null) {
      entry.lastTurnUserMessageId = entry.currentTurnUserMessageId
    }
    entry.currentTurnUserMessageId = null
    entry.retryAt = retryAt
    this.foldSettledTrace(entry)
    if (
      entry.busy !== previousBusy ||
      entry.activity !== previousActivity ||
      entry.activityDetail !== previousActivityDetail ||
      entry.live !== previousLive ||
      entry.busySince !== previousBusySince ||
      entry.currentTurnUserMessageId !== previousTurnUserMessageId ||
      entry.traceOpen !== previousTraceOpen ||
      entry.retryAt !== previousRetryAt ||
      entry.parkedAt !== previousParkedAt
    ) {
      this.#notify()
    }
  }

  /** Mark the run idle and close the trace unless the user opened it. */
  setIdle(projectId: string, threadId: string): void {
    const entry = this.entry(projectId, threadId)
    const previousBusy = entry.busy
    const previousActivity = entry.activity
    const previousActivityDetail = entry.activityDetail
    const previousLive = entry.live
    const previousBusySince = entry.busySince
    const previousTurnUserMessageId = entry.currentTurnUserMessageId
    const previousTraceOpen = entry.traceOpen
    const previousRetryAt = entry.retryAt
    if (previousBusy) {
      entry.settledAt = Date.now()
    }
    entry.awaitingDispatchSince = null
    entry.busy = false
    entry.activity = 'session'
    entry.activityDetail = null
    entry.live = false
    entry.busySince = null
    if (entry.currentTurnUserMessageId !== null) {
      entry.lastTurnUserMessageId = entry.currentTurnUserMessageId
    }
    entry.currentTurnUserMessageId = null
    entry.retryAt = null
    this.foldSettledTrace(entry)
    if (
      entry.busy !== previousBusy ||
      entry.activity !== previousActivity ||
      entry.activityDetail !== previousActivityDetail ||
      entry.live !== previousLive ||
      entry.busySince !== previousBusySince ||
      entry.currentTurnUserMessageId !== previousTurnUserMessageId ||
      entry.retryAt !== previousRetryAt ||
      entry.traceOpen !== previousTraceOpen
    ) {
      this.#notify()
    }
  }

  /** Clear the run state for a thread (e.g. on deletion). */
  clear(projectId: string, threadId: string): void {
    const key = threadKey(projectId, threadId)
    this.#runs.delete(key)
    this.#cancelBusyTimer(key)
    this.#visibleBusy.delete(key)
    this.#notify()
  }

  #notify(): void {
    this.#syncVisibleBusy()
    this.runs = new Map(this.#runs)
  }

  #cancelBusyTimer(key: string): void {
    const timer = this.#busyTimers.get(key)
    if (timer === undefined) return
    clearTimeout(timer)
    this.#busyTimers.delete(key)
  }

  #syncVisibleBusy(): void {
    for (const [key, entry] of this.#runs) {
      const shown = this.#visibleBusy.get(key) ?? false
      if (entry.busy === shown) {
        this.#cancelBusyTimer(key)
        continue
      }
      if (this.#busyTimers.has(key)) continue
      const timer = setTimeout(() => {
        this.#busyTimers.delete(key)
        const latest = this.#runs.get(key)?.busy ?? false
        const current = this.#visibleBusy.get(key) ?? false
        if (latest === current) return
        this.#visibleBusy.set(key, latest)
      }, RUN_PRESENTATION_DEBOUNCE_MS)
      this.#busyTimers.set(key, timer)
    }
    for (const key of [...this.#visibleBusy.keys()]) {
      if (this.#runs.has(key)) continue
      this.#cancelBusyTimer(key)
      this.#visibleBusy.delete(key)
    }
  }
}

export const agentRuns = new AgentRunsStore()
