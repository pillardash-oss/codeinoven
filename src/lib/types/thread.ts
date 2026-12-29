import type { BoundScopeRebind, ScopeSlice } from './scope'
import type { ScopeWorktreeHealthCategory } from './scope-worktree'
import type { AuthoredWorkKind } from '../ipc/design'
import type { ThreadSettings } from './agent'
import { workerReportsToCoordinator } from './agent'
import type { ThreadContextUsage } from './usage'
import type { AssistantSchedule } from './schedule'
import type { RunBaseRecord } from './receipt'
import { ASSISTANT_SPACE_ID, GLOBAL_BROWSER_PROJECT_ID } from './project'

/** Placeholder title for threads that have not been auto-titled yet. */
export const DEFAULT_THREAD_TITLE = 'New Thread'

export type ThreadStatus =
  | 'created'
  | 'planning'
  | 'awaiting_approval'
  | 'spec'
  | 'executing'
  | 'working-paused'
  | 'interrupted'
  | 'completed'
  | 'failed'

import {
  isThreadAwaitingUserStatus,
  isThreadBusyStatus,
  isThreadExecutionActiveStatus,
  isThreadRetryPausedStatus,
  threadStatusPolicy
} from '../thread-status-policy'

export function scopeSliceForStatus(status: ThreadStatus): ScopeSlice {
  return threadStatusPolicy(status).scopeSlice
}

export type ThreadTitleSource = 'default' | 'auto' | 'manual'

/**
 * The project scope a thread runs in, when that differs from its home.
 *
 * The definition lives beside `ScopeTarget`, because it is the same pair; this
 * alias only keeps the name earlier call sites imported.
 */
export type ThreadBoundScope = BoundScopeRebind

/**
 * The assistant that dispatched a project thread into existence, recorded once
 * when the dispatch is accepted.
 *
 * The project board is where an orchestrated run actually lands, and its row
 * states origin from this record rather than from a colour or an inferred
 * status. Written once and never rewritten by a later run, so a thread cannot
 * drift away from the dispatch that created it.
 */
export interface ThreadDispatchOrigin {
  /** Assistant whose turn made the dispatch, when an assistant made it. */
  assistantId?: string
  assistantName?: string
  /**
   * The speaker at the moment of the dispatch: name, colour and mark.
   *
   * A delegation reports back into the initiating thread long after it started,
   * possibly across a restart when the in-memory handoff is gone. The thread row
   * is the durable record, so the speaker travels with it and the report keeps
   * the right name and icon without a second lookup or a guess.
   */
  author?: import('./agent-message').MessageAuthor
  initiatorProjectId: string
  initiatorThreadId: string
  at: number
}

/**
 * Why a run was parked instead of started.
 *
 * Typed rather than a string so the row and the receipt can offer the exact
 * repair the app already guides (`isScopeWorktreeHealthRepairable`) instead of
 * matching prose. `message` is the guidance string main already produces, kept
 * so a surface that can only render text still tells the user what to do.
 */
export interface ThreadParkReason {
  category: ScopeWorktreeHealthCategory
  message: string
  projectId: string
  scopeBucketId: string
}

/**
 * The answer to a scope change: the moved thread, or the sentence explaining
 * why the app refused to move it.
 *
 * A refusal travels as data rather than as a rejected invoke, because Electron
 * logs every rejected `ipcMain.handle` call and refusing a move into a working
 * worktree thread is user feedback, not an app failure. The renderer toasts the
 * sentence and nothing reaches a log.
 */
export type ThreadScopeMoveResult = { ok: true; thread: Thread } | { ok: false; refusal: string }

/**
 * How a persisted thread row is announced to the app's surfaces.
 *
 * The row is always pushed to the windows and to the observers: a status the UI
 * shows must arrive whatever the reason for the write. Only the notification is
 * optional, because one user prompt can settle more than once (a harness that
 * ends the turn, then continues it with its own internal instruction) and the
 * reader must be interrupted for the first settle only.
 */
export interface ThreadAnnounceOptions {
  /** False when this write must not raise a completion notification. */
  notify?: boolean
}

export interface Thread {
  id: string
  projectId: string
  providerId: string
  title: string
  /** How the title was set; guards against overwriting manual renames. */
  titleSource: ThreadTitleSource
  status: ThreadStatus
  pinned: boolean
  /** Project-view bookmark; bookmarks are also pinned across other views. */
  bookmarked?: boolean
  /** Timestamp (ms) when the thread was pinned; pins are ordered newest-first by this. */
  pinnedAt?: number
  /** Position for manual drag-to-reorder; items without sortOrder fall back to lastActivity. */
  sortOrder?: number
  /** Position within its current scope bucket and slice; independent of project ordering. */
  scopeSortOrder?: number
  archived: boolean
  /** Whether the user has viewed this thread since its last activity. */
  read: boolean
  /** Whether the user is actively composing into this thread: typing in the
   *  composer or dictating a voice recording. Persisted edge-triggered so
   *  bounded DB listings always keep a thread that is being drafted, whatever
   *  its age, and other instances can surface it too. */
  drafting?: boolean
  /** Latest committed composer draft (JSON `ComposerDraftEntry` shape),
   *  written ~10s after the last draft activity. Restores drafts across
   *  restarts and surfaces them to other instances. */
  draftJson?: string | null
  /** Git branch associated with this thread, when known. */
  branch?: string
  /** Stable agent-work directory name shared by forks of the same feature. */
  featureSlug?: string
  /**
   * The authored-work session this thread is in, recorded the moment it enters
   * one (the `@cio-design`/`@cio-video` tag, or a preview into a work root). A
   * thread row draws its marker straight from this field, so no message scan
   * stands between the persisted fact and the sidebar.
   */
  authoredWorkKind?: AuthoredWorkKind
  /**
   * Every authored-work session this thread has entered, written at the same
   * moments as `authoredWorkKind` above and never cleared, because the row draws
   * one marker per kind: a thread that designed something and later cut a video
   * about it shows both. `authoredWorkKind` still says which session it is in
   * now, which is what a preview resolves against. Always in the app's canonical
   * order, so the glyphs never swap places between renders.
   */
  authoredWorkKinds?: AuthoredWorkKind[]
  /** User-defined feature bucket used by the project's Scope board. */
  scopeBucketId?: string
  /**
   * The project scope this thread actually works in, when it works in a real
   * checkout that is not its home.
   *
   * `projectId` answers two questions at once, and this field separates them.
   * Home (where the thread appears) stays `projectId`; workspace (which
   * checkout the session runs in, what the file tree mounts, what Changes and
   * Git read) becomes this. An assistant task bound to a project carries both.
   *
   * Absent keeps today's behaviour exactly: the home container's own
   * app-storage directory (`assistant-cwd/<assistantId>`, `chats-cwd/<threadId>`,
   * `browser-cwd/<threadId>`), or the project root for a real project thread.
   * Assistant-space only: a project thread already names its own scope.
   */
  boundScope?: BoundScopeRebind
  /**
   * The commit a run started from, recorded once when the run begins so its
   * receipt answers "what did this run do" rather than "what is in this
   * checkout now". Absent means no base was ever recorded, which the receipt
   * reports instead of borrowing today's state.
   */
  runBase?: RunBaseRecord
  /** Assistant origin of an orchestrated dispatch, written once at creation. */
  dispatchOrigin?: ThreadDispatchOrigin
  /** Set while a run is parked on its bound scope's health; cleared on repair. */
  parkReason?: ThreadParkReason
  /** Per-thread agent configuration (harness, model, thinking, permissions). */
  settings?: ThreadSettings
  /** Distinct agent harnesses used across this thread's session, newest first. */
  usedHarnessIds?: string[]
  /** Last-known context/token usage snapshot, for instant meter restore. */
  contextUsage?: ThreadContextUsage
  /** Harness session id bound to this thread, once a conversation has started. */
  sessionId?: string
  /** Harness that created the bound session. A session never moves across
   *  harnesses: even when `settings.harnessId` changes (mid-run switch), this
   *  field keeps identifying the driver that owns `sessionId` so the old
   *  session is read/synced through the correct driver. */
  sessionHarnessId?: string
  /** Account container that owns the bound native session. */
  sessionAccountId?: string
  /** Diagnostic text of the most recent failure (message plus any raw
   *  detail/stack the engine captured). Persisted on the thread row so a run
   *  that failed while no window was open still explains itself when the app is
   *  next opened. Cleared whenever the thread leaves the `failed` status. */
  lastError?: string
  /** Epoch ms the failure in `lastError` was recorded. Absent when the thread
   *  is not currently failed. */
  lastErrorAt?: number
  /** Outcome of the most recent settled run. Absent while a run is in flight
   *  or has never settled; `parked` marks a gate that waited for the user. */
  lastOutcome?: 'completed' | 'failed' | 'parked'
  /** Last specification card explicitly dismissed by the user. */
  dismissedSpecId?: string
  dismissedSpecVersion?: number
  /** Audit gate for the latest implementation turn. */
  auditState?: 'offered' | 'running' | 'report_ready' | 'reworking'
  /**
   * Durable Engineering marker: set the first time this thread engages the
   * Engineering lifecycle (a stage is selected and applied, or a run starts)
   * and never cleared. A thread row draws its Engineering indicator straight
   * from this field, so no lifecycle round trip stands between the persisted
   * fact and the sidebar.
   */
  engineering?: boolean
  /** Independent (spec-less) audit is enabled for this thread. Excludes
   *  engineering modes for the thread's lifetime and is never inherited by
   *  forks or new threads created from this thread. */
  independentAudit?: boolean
  /** Set permanently once the first independent audit run starts; the
   *  composer switch disappears and the audit coordinator stays for the
   *  thread's lifetime. */
  independentAuditInitialized?: boolean
  /** Persisted count of completed Achievement audit cycles. */
  loopIteration?: number
  /** Latest persisted audit report surfaced by the thread. */
  activeAuditId?: string
  activeAuditVersion?: number
  /** Exact finalized document selected for direct Brainstorm implementation. */
  implementationBrainstorm?: { id: string; version: number }
  /** Assignment workflow that owns this thread, when it is a coordinator or worker. */
  assignmentId?: string
  /** Role used to scope Assignment orchestration capabilities. */
  assignmentRole?: 'coordinator' | 'worker'
  /** Stable Assignment task identity for a worker or Sr. Engineer turn. */
  assignmentTaskId?: string
  /** Coordinator thread for a durable Assignment worker. */
  coordinatorThreadId?: string
  /** Durable Achievement role when the workflow does not use an Assignment graph. */
  achievementRole?: 'coordinator' | 'auditor'
  /**
   * The goal this thread's Achievement loop must reach, when it works without an
   * approved specification. It is captured from the achievement tool call (the
   * user's own words) or from the thread conversation, and the independent audit
   * judges the delivered work against it. An approved specification always wins
   * over this goal; the field stays for the durable record of what was asked.
   */
  achievementGoal?: string
  /** Durable Auditor owned by this Achievement coordinator. */
  auditorThreadId?: string
  /** Reject renderer-originated prompts while permitting internal orchestration turns. */
  userInputLocked?: boolean

  // ─── Assistant task fields (assistant space only) ────────────────────────
  /** Assistant this assistant task belongs to, when it is grouped. */
  assistantId?: string
  /** Custom icon key shown in the task row's provider-icon slot. */
  assistantIconType?: string
  /** Custom image filename shown in the task row's provider-icon slot. */
  assistantIcon?: string
  /** Per-task schedule override; falls back to the assistant schedule when undefined. */
  scheduleOverride?: AssistantSchedule | null
  /**
   * Explicitly whether this task runs on a schedule, overriding its assistant.
   * Absent inherits the assistant's `scheduled` flag, so an assistant can hold one
   * function that fires on the clock and another the user only drives by hand.
   * An assistant-less task defaults to unscheduled unless it carries its own
   * schedule.
   */
  scheduled?: boolean
  /** Epoch ms of the last scheduled run fired on this task. */
  lastRunAt?: number
  /**
   * Epoch ms a run was last dispatched on this task, scheduled or manual. Kept
   * apart from `lastRunAt` (the scheduler's slot claim, which a missed slot also
   * writes) so the panel's "last run" never reports a slot that never ran.
   */
  lastDispatchedAt?: number
  /** Epoch ms of the last run that finished successfully (a `completed` turn). */
  lastSuccessAt?: number
  /**
   * The assistant's seed task: the "Getting started" conversation where the
   * knowledge is authored. It carries a fixed title and runs no auxiliary work
   * (auto-title, memory extraction), so its first exchange stays a pure
   * planning chat rather than a task run.
   */
  assistantGettingStarted?: boolean
  /**
   * The assistant task this thread is a run of. Every scheduled fire and every
   * manual "Run now" executes on a fresh thread that carries this link, so a
   * run never piles into the task's own conversation. Absent on a task; a
   * thread with this set is a run, is never scheduled itself, and is listed
   * under its task (see `isAssistantRunThread`).
   */
  assistantTaskId?: string
  /**
   * True only on a run thread dispatched automatically by the scheduler (a
   * scheduled fire or a catch-up). Manual runs and assistant task threads leave
   * it absent, so model fallback can never move a conversation the user drives.
   */
  assistantScheduledRun?: boolean

  // ─── Group thread fields ─────────────────────────────────────────────────
  /**
   * Assistants taking part in this thread, by assistant id, when the thread is a
   * group conversation rather than one assistant's own thread. The first entry
   * is the host that answers the user directly; every other entry may be pulled
   * in by delegation and speaks under its own name and icon.
   *
   * A thread with no participants is an ordinary thread. Don's thread is the
   * seeded group with `['don']`, so one rendering path serves it and any group
   * the user creates between assistants.
   */
  groupParticipants?: string[]
  /** The name the user gave a group thread, when it is not just its host's name. */
  groupTitle?: string

  createdAt: number
  updatedAt: number
  lastActivity: number
  workingDirectory: string
}

/**
 * A private, user-only note attached to a thread. Notes are never included in
 * agent context or prompts   they exist so the user can remind themselves what
 * they intended to do on a thread and return to it later. Deleting the thread
 * deletes its note (ON DELETE CASCADE).
 */
export interface ThreadNote {
  threadId: string
  /** Markdown body of the note. */
  body: string
  createdAt: number
  updatedAt: number
}

/**
 * Whether a thread is a group conversation between assistants.
 *
 * Read everywhere the transcript decides between one speaker and many, so the
 * rule lives here instead of each surface re-deriving it from a possibly empty
 * participant list.
 */
export function isGroupThread(thread: Pick<Thread, 'groupParticipants'>): boolean {
  return (thread.groupParticipants?.length ?? 0) > 0
}

/** The host assistant of a group thread: the one that answers the user first. */
export function groupThreadHost(
  thread: Pick<Thread, 'groupParticipants' | 'assistantId'>
): string | undefined {
  return thread.groupParticipants?.[0] ?? thread.assistantId
}

/** A thread that lives in the assistant space (an assistant task). */
export function isAssistantThread(thread: Thread): boolean {
  return thread.projectId === ASSISTANT_SPACE_ID
}

/**
 * A browser tab's assistant conversation, which lives in the hidden global
 * browser container.
 *
 * These rows are real threads so a per-tab conversation persists, but they are
 * never user threads: their surface is the browser's own rail, not any
 * workspace list. Every ingestion into a workspace list or search has to drop
 * them, because a `thread:updated` broadcast is not a list and would otherwise
 * push one phantom row into the Threads timeline.
 */
export function isBrowserAssistantThread(thread: Pick<Thread, 'projectId'>): boolean {
  return thread.projectId === GLOBAL_BROWSER_PROJECT_ID
}

/**
 * Whether a thread is an assistant's "Getting started" authoring thread. Auxiliary
 * work   prompt-derived titles and memory extraction   is suppressed on it.
 */
export function isAssistantSetupThread(thread: Pick<Thread, 'assistantGettingStarted'>): boolean {
  return thread.assistantGettingStarted === true
}

/**
 * Whether a thread is one run of an assistant task rather than a task itself.
 * A run hangs off its task through `assistantTaskId`, is never scheduled, and
 * is listed under that task instead of in the task list.
 */
export function isAssistantRunThread(thread: Pick<Thread, 'assistantTaskId'>): boolean {
  return thread.assistantTaskId !== undefined
}

/**
 * A worker or auditor thread owned by an Achievement/Assignment coordinator
 * (the Sr. Engineer). These threads are orchestration internals: they never
 * notify on their own, are hidden from the regular projects/threads surfaces,
 * and surface only inside their scoped container (scope board) and the
 * coordinator panels. The coordinator thread itself is always a normal,
 * user-facing thread and never matches this predicate.
 */
/**
 * Whether the thread is the Sr. Engineer of a coordinated workflow   an
 * Assignment coordinator or an Achievement coordinator. Such a thread is the
 * root of a workflow group: it owns its worker/auditor children, and the whole
 * group is one unit of instance ownership (see `workflowGroupThreads`).
 */
export function isWorkflowCoordinatorThread(thread: Thread | null | undefined): boolean {
  return thread?.assignmentRole === 'coordinator' || thread?.achievementRole === 'coordinator'
}

export function isOrchestrationChildThread(
  thread: Pick<
    Thread,
    'achievementRole' | 'assignmentRole' | 'assignmentId' | 'coordinatorThreadId'
  >
): boolean {
  if (thread.assignmentRole === 'coordinator' || thread.achievementRole === 'coordinator') {
    return false
  }
  return (
    thread.achievementRole === 'auditor' ||
    thread.assignmentRole === 'worker' ||
    thread.assignmentId !== undefined ||
    thread.coordinatorThreadId !== undefined
  )
}

/**
 * Whether a thread is a pawn agent, and optionally one spawned by a given
 * thread.
 *
 * A pawn is the app's agent-owned worker thread: it carries its spawner in
 * `coordinatorThreadId` and no Assignment or Achievement role, which is what
 * tells it apart from an orchestration worker of those workflows. The user's
 * threads never carry a coordinator, so this predicate is what every surface
 * reads when it has to know "this thread owns pawn agents" or "this thread IS a
 * pawn agent".
 *
 * Input lock is part of the identity, not decoration. A pawn refuses user-origin
 * prompts, and it is the one field an Assignment worker never carries: older
 * worker rows lost their `assignmentRole`/`assignmentId` (partial writes, a
 * version before roles existed) while keeping the coordinator, and without the
 * lock those orphans read as pawns on every board that lists them.
 */
export function isPawnWorkerThread(
  thread: Pick<
    Thread,
    | 'coordinatorThreadId'
    | 'assignmentRole'
    | 'achievementRole'
    | 'assignmentId'
    | 'userInputLocked'
  >,
  spawnerThreadId?: string
): boolean {
  const spawner = thread.coordinatorThreadId
  if (spawner === undefined) return false
  if (spawnerThreadId !== undefined && spawner !== spawnerThreadId) return false
  if (thread.userInputLocked !== true) return false
  if (thread.assignmentRole !== undefined || thread.achievementRole !== undefined) return false
  return thread.assignmentId === undefined
}

/** A harness is actively producing work for this persisted thread. */
export function isThreadWorking(thread: Thread): boolean {
  return isThreadExecutionActiveStatus(thread.status)
}

/** True while the row should continue presenting an in-progress indicator. */
export function isThreadBusy(thread: Thread): boolean {
  return isThreadBusyStatus(thread.status)
}

/** True when the provider is paused until an automatic retry deadline. */
export function isThreadRetryPaused(thread: Thread): boolean {
  return isThreadRetryPausedStatus(thread.status)
}

/**
 * True while the thread is parked on the user (a permission, question, or
 * secret card, or a reviewable artifact waiting on them) and produces no work.
 * Its session stays bound while a card waits, so the status is the authority.
 */
export function isThreadAwaitingUser(thread: Thread): boolean {
  return isThreadAwaitingUserStatus(thread.status)
}

/**
 * Whether a thread participates in read/unread tracking.
 *
 * Every regular thread does. Among orchestration children only a worker whose
 * reporting the user switched off does: that worker is the one the user works
 * with directly, so its finished work is theirs to read, and the mark rolls up
 * onto the Sr. Engineer's row (see {@link coordinatorHasUnreadWorkers}) rather
 * than staying a rail icon. A reporting worker hands its finished task back to
 * the Sr. Engineer, so the Assignment lifecycle (reported, auditing, rework) is
 * its indicator and it never carries a read state. Auditors and pawns report into
 * the cycle or run that owns them and stay silent the same way.
 */
export function threadTracksReadStatus(thread: Thread): boolean {
  if (!isOrchestrationChildThread(thread)) return true
  return thread.assignmentRole === 'worker' && !workerReportsToCoordinator(thread.settings)
}

/**
 * Whether a run was started from a group conversation.
 *
 * The assistant it was handed to speaks in that group, and the group is where its
 * answer is reported, so the run's own row is not where the reader meets the
 * result. Such a run never claims the unread mark: the reply landing in the group
 * is what says the answer arrived, and the group is the row that carries it.
 */
export function isGroupDispatchedRun(thread: Pick<Thread, 'dispatchOrigin'>): boolean {
  const origin = thread.dispatchOrigin
  return Boolean(origin?.author && origin.initiatorThreadId)
}

/**
 * Whether the coordinator row must still read as unread because one of its
 * workers has not been read yet. Only non-reporting workers hold the dot open:
 * a reporting worker's progress is visible through the Assignment lifecycle
 * instead. The row clears only once the coordinator itself and every one of
 * its non-reporting workers is read.
 */
export function coordinatorHasUnreadWorkers(
  coordinator: Thread,
  threads: readonly Thread[]
): boolean {
  if (coordinator.assignmentId === undefined && coordinator.assignmentRole !== 'coordinator') {
    return false
  }
  return threads.some(
    (candidate) =>
      candidate.coordinatorThreadId === coordinator.id &&
      threadTracksReadStatus(candidate) &&
      !candidate.read
  )
}

/**
 * The Sr. Engineer is the public source of truth for delegated work. Its row
 * remains active while any owned worker/auditor is active, even though the
 * coordinator's own harness turn is intentionally idle between handoffs.
 */
export function coordinatorHasActiveDelegates(
  coordinator: Thread,
  threads: readonly Thread[]
): boolean {
  const isOrchestrationCoordinator = isWorkflowCoordinatorThread(coordinator)
  // An Independent Audit runs on a dedicated (hidden) auditor thread even
  // though its parent is a plain thread without a coordinator role: the parent
  // row must still pulse while that auditor works.
  const isIndependentAuditParent = coordinator.independentAudit === true
  if (
    (isOrchestrationCoordinator || isIndependentAuditParent) &&
    coordinator.auditState === 'running'
  ) {
    return true
  }
  // A pawn agent is a thread of its own, so the thread that spawned it has
  // delegated work running even though its own harness turn is idle between
  // hand-offs. That is every thread's rule, not only a coordinator's: any thread
  // can own pawns.
  return threads.some((candidate) => {
    if (candidate.id === coordinator.id || !isThreadWorking(candidate)) return false
    if (isPawnWorkerThread(candidate, coordinator.id)) return true
    if (!isOrchestrationCoordinator && !isIndependentAuditParent) return false
    return (
      candidate.coordinatorThreadId === coordinator.id ||
      coordinator.auditorThreadId === candidate.id ||
      (coordinator.assignmentId !== undefined &&
        candidate.assignmentId === coordinator.assignmentId &&
        isOrchestrationChildThread(candidate))
    )
  })
}

/**
 * Whether one of the threads this one owns is parked on the user.
 *
 * A worker, auditor or pawn is a real thread with a gate of its own, but nobody
 * ever sees it as a row: the rail folds it into the row that owns it. A gate
 * there is the user's to answer and nothing else can clear it, so the owner's
 * row is the one that has to say so   and it says so whether its own turn is
 * running or idle, because the work it started is standing still. This is that
 * one rule; the renderer answers it from an index of the same thread list (see
 * `delegatesAwaitingUser`) and a guard test holds the two together.
 */
export function coordinatorHasParkedDelegates(
  coordinator: Thread,
  threads: readonly Thread[]
): boolean {
  return threads.some(
    (candidate) =>
      candidate.id !== coordinator.id &&
      candidate.coordinatorThreadId === coordinator.id &&
      isThreadAwaitingUser(candidate)
  )
}

/**
 * The thread whose row stands for the open thread. A worker or auditor child
 * never appears in the sidebar, so its coordinator (the Sr. Engineer) row
 * represents it: the parent stays visible and reads as the active row while
 * the user works inside the child.
 */
export function activeThreadRowId(thread: Thread | null | undefined): string | null {
  if (!thread) return null
  if (isOrchestrationChildThread(thread) && thread.coordinatorThreadId) {
    return thread.coordinatorThreadId
  }
  return thread.id
}

/**
 * The thread that created this one, as the row a delegation board belongs to.
 *
 * A pawn names its spawner in `coordinatorThreadId` and lives in the spawner's
 * own project. A dispatched run records the thread that asked for it in
 * `dispatchOrigin`, and that thread is usually in another project. A thread the
 * user started was created by nobody, so it answers null.
 *
 * This is the row, not the view: a spawned thread's board lists its siblings, and
 * the board must stay that row's board wherever the reader opened it from.
 */
export function delegationSpawnerRow(
  thread: Thread | null | undefined
): { projectId: string; threadId: string } | null {
  if (!thread) return null
  const spawner = thread.coordinatorThreadId
  if (spawner !== undefined) return { projectId: thread.projectId, threadId: spawner }
  const origin = thread.dispatchOrigin
  if (!origin?.initiatorProjectId || !origin.initiatorThreadId) return null
  return { projectId: origin.initiatorProjectId, threadId: origin.initiatorThreadId }
}

export interface CreateThreadInput {
  id?: string
  projectId: string
  providerId: string
  title: string
  workingDirectory?: string
  settings?: ThreadSettings
  titleSource?: ThreadTitleSource
  featureSlug?: string
  scopeBucketId?: string
  assignmentId?: string
  assignmentRole?: Thread['assignmentRole']
  assignmentTaskId?: string
  coordinatorThreadId?: string
  achievementRole?: Thread['achievementRole']
  auditorThreadId?: string
  userInputLocked?: boolean
  /** Seed the durable Engineering marker: a fork of an Engineering thread
   *  opens as one too, so its row keeps the Engineering indicator. */
  engineering?: boolean
  assistantId?: string
  assistantIconType?: string
  assistantIcon?: string
  scheduleOverride?: AssistantSchedule | null
  scheduled?: boolean
  assistantGettingStarted?: boolean
  /** Set when creating a run thread: the assistant task it runs. */
  assistantTaskId?: string
  /** Set when the run is dispatched automatically by the scheduler. */
  assistantScheduledRun?: boolean
  /** Participants of a group thread, host first (see `Thread.groupParticipants`). */
  groupParticipants?: string[]
  groupTitle?: string
  /** Project scope this thread works in when it is not its home container. */
  boundScope?: BoundScopeRebind
  /** Commit the run starts from, recorded once by whoever starts it. */
  runBase?: RunBaseRecord
  /** Assistant origin of an orchestrated dispatch, written once at creation. */
  dispatchOrigin?: ThreadDispatchOrigin
}

/** Where a thread search match was found. */
export type ThreadSearchMatchKind = 'title' | 'message' | 'intent'

/** One thread surfaced by thread search, with the strongest match context. */
export interface ThreadSearchResult {
  thread: Thread
  kind: ThreadSearchMatchKind
  /** Role of the best matching message, present for message matches. */
  role?: 'user' | 'assistant'
  /** Excerpt of the matching conversation content around the match. */
  snippet?: string
  /** Timestamp of the best matching message. */
  timestamp?: number
  /**
   * Cosine similarity for an intent match. Present only when `kind` is
   * `'intent'`; the exact value is internal to ranking and never shown.
   */
  score?: number
}

/**
 * A thread whose in-flight turn belongs to a different CodeInOven instance.
 *
 * Two instances share one config root, and therefore one thread table and one
 * `active_turns` ledger, while each process owns only its own harness processes
 * and event stream. A thread can therefore be genuinely working while a window
 * receives none of its output: this notice is that fact, projected for the
 * window that does not own the run.
 */
export interface ForeignRunNotice {
  projectId: string
  threadId: string
  /** Whether this run belongs to a coordinated workflow. A workflow is one unit
   *  of ownership, so transferring it moves the Sr. Engineer and every worker,
   *  never a single thread. */
  workflow: boolean
}

/**
 * Outcome of moving a foreign run to this instance.
 *
 * `ok: false` always carries a user-facing reason, because the only caller is a
 * window asking to take over a run it cannot see, and a silent failure would
 * leave the transfer card stuck with no explanation.
 */
export type ThreadTransferResult =
  { ok: true; noLongerForeign?: true } | { ok: false; reason: string }

export type HistoryRole = 'user' | 'assistant' | 'system' | 'tool'

export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  result?: string
}

export interface HistoryEntry {
  id: string
  role: HistoryRole
  content: string
  metadata?: {
    toolCalls?: ToolCall[]
    fileRefs?: string[]
    checkpointId?: string
  }
  timestamp: number
}
