import { stat } from 'fs/promises'
import { isAbsolute, join, resolve } from 'path'
import {
  interruptedSubagentsNote,
  runningWorkers,
  withHandedOffWorkersNote,
  type HandedOffWorker
} from '../thread-transfer-service/thread-transfer-workers'
import { Logger } from '../../system/logger'
import { DEFAULT_HARNESS } from '../../../lib/harness-default'
import { broadcastThreadUpdate, updateRetryWakeWindow } from '../thread-events'
import { validateEntityId, validateThreadSettings } from '../../ipc/ipc-validation'
import type { CompactionFallbackContext, HarnessDriver } from '../../drivers/driver.interface'
import type { PendingRetryRecord } from '../../system/retry-scheduler-service'
import type { AgentMessage, AgentProviderIssue, ThreadStatus, Thread } from '../../../lib/types'
import {
  ASSISTANT_SPACE_ID,
  INBOX_PROJECT_ID,
  isOrchestrationChildThread
} from '../../../lib/types'
import {
  readTurnStreamLog,
  storageTurnStreamSource,
  type TurnStreamLogRead
} from '../turn-stream-log'
import { backgroundIo } from '../../system/background-io'
import {
  classifyProviderIssue,
  isUsageResetWaitIssue,
  TRANSIENT_PROVIDER_RETRY_MS
} from '../../../lib/provider-issue'
import { GLOBAL_BROWSER_PROJECT_ID } from '../../../lib/ipc/browser'
import {
  PROJECT_DATA_DIRECTORY,
  assistantThreadWorkspaceDirectory,
  browserThreadWorkspaceDirectory,
  chatThreadWorkspaceDirectory,
  featureArtifactDirectory,
  featureSlugFromTitle
} from '../../../lib/project-artifacts'
import { messageId as createMessageId } from '../../../lib/id'
import type { SessionInfo } from './chat-engine-types'
import { rawErrorMessage } from './chat-engine-errors'
import {
  SPEC_CONTRACT_CONTINUATION_PROMPT,
  USAGE_RESET_FALLBACK_RETRY_MS,
  WORKING_STATUS_RECONCILE_INTERVAL_MS,
  WORKING_STATUS_RECONCILE_MAX_SESSIONS
} from './chat-engine-constants'
import { turnStreamPath } from './chat-engine-pure'
import type { ChatEngine } from '../chat-engine'
import type { PendingQuestionInfo } from './chat-engine-types'

/**
 * Whether a question card is still waiting on the user for this thread.
 *
 * A parked card owns the thread's next step whatever else the engine was doing
 * when it was raised. Any path that would dispatch a new turn has to ask this
 * first, or it rewrites the row's `awaiting_approval` status back to a working
 * one and the card waits behind a rail that reports progress instead.
 */
function threadHasPendingQuestion(
  pendingQuestions: ReadonlyMap<string, PendingQuestionInfo>,
  projectId: string,
  threadId: string
): boolean {
  for (const pending of pendingQuestions.values()) {
    if (pending.request.projectId === projectId && pending.request.threadId === threadId) {
      return true
    }
  }
  return false
}

/**
 * What a fallback resume did, so the caller can tell the three apart.
 *
 * `busy` means the failed session is still running a live turn (a native
 * harness retry, for instance): the chain must stop there rather than arm a
 * second model under a turn that is already in flight. `refused` means nothing
 * was dispatched and the caller should advance to its next candidate.
 */
export type AssistantFallbackResumeOutcome = 'dispatched' | 'busy' | 'refused'

/** ChatEngine thread-lifecycle: one concern, moved verbatim from the composition root. */
export class ChatEngineThreadLifecycle {
  constructor(private readonly host: ChatEngine) {}

  /**
   * Why a sub-agent card is closed when the run that spawned it was interrupted.
   *
   * A nested sub-agent is a session inside the harness process its parent turn
   * owns, so the process going down with the app ends the worker with it. The
   * card is corrected rather than left spinning, and the note the resumed agent
   * receives explains what to do about it.
   */
  private static readonly INTERRUPTED_SUBAGENT_ERROR =
    'This sub-agent was still running when the app closed, so it ended without producing a result. Its work did not complete.'

  /**
   * Locate the plan and progress this thread is executing.
   *
   * A thread with a feature slug owns `.cio/specs/<slug>`, the authoritative
   * pair for engineering work. Every other thread keeps its plan beside its own
   * scratch work, in the `.cio/work/<feature>` directory named after the slug of
   * its own title   the same derivation the rest of the app uses. The newest
   * work directory in the project is deliberately not consulted: it belongs to
   * whichever chat wrote last, so it attached another thread's plan to this
   * thread's checkpoint. Publishing no plan is the honest outcome when this
   * thread's directory is not there.
   */
  async resolveThreadPlan(
    projectPath: string,
    threadId: string
  ): Promise<CompactionFallbackContext> {
    const row = this.host.database.get<{ feature_slug: string | null; title: string | null }>(
      'SELECT feature_slug, title FROM threads WHERE id=?',
      threadId
    )
    // A slug that no longer round-trips is not a directory this app wrote, so
    // it is never joined into a path.
    const slug = row?.feature_slug
    const specDirectory =
      slug && featureSlugFromTitle(slug) === slug
        ? join(projectPath, featureArtifactDirectory(slug))
        : null
    const directory =
      specDirectory ?? (await this.threadWorkDirectory(projectPath, threadId, row?.title ?? ''))
    if (!directory) {
      return { threadId, plan: null, progress: null, planPath: null, progressPath: null }
    }
    const plan = await this.host.units['media-artifacts'].readPlanArtifact(
      join(directory, 'plan.md')
    )
    const progress = await this.host.units['media-artifacts'].readPlanArtifact(
      join(directory, 'progress.md')
    )
    return {
      threadId,
      plan: plan?.text ?? null,
      progress: progress?.text ?? null,
      planPath: plan?.path ?? null,
      progressPath: progress?.path ?? null
    }
  }

  /**
   * This thread's own `.cio/work/<feature>` scratch directory, or null.
   *
   * The feature slug comes from the thread's title, matching
   * `projectArtifactDirectory()`, and both the feature-level layout
   * (`.cio/work/<feature>/plan.md`) and the thread-scoped one
   * (`.cio/work/<feature>/<threadId>/plan.md`) are accepted.
   */
  async threadWorkDirectory(
    projectPath: string,
    threadId: string,
    title: string
  ): Promise<string | null> {
    const root = join(projectPath, PROJECT_DATA_DIRECTORY, 'work', featureSlugFromTitle(title))
    for (const directory of [root, join(root, threadId)]) {
      try {
        if ((await stat(join(directory, 'plan.md'))).isFile()) return directory
      } catch {
        // Not this layout; try the next one.
      }
    }
    return null
  }

  /**
   * Bring a thread's harness session up before its next turn needs it.
   *
   * Spawning the harness is the slow part of a first send, and the app knows one
   * is coming while the user is still reading whatever is holding it. Warming
   * here means the prompt that follows finds its process already running, and the
   * turn itself is unchanged: the driver's own send path takes the same route it
   * always did, just with the spawn already paid for.
   *
   * Best-effort by construction. A driver with no transport to warm, a harness
   * that is not installed, an unavailable model, a project that moved: every one
   * of those leaves the thread exactly as it was, and the send starts the session
   * the normal way. Nothing here may fail a turn, so nothing here throws.
   */
  async warmThreadSession(projectId: string, threadId: string): Promise<boolean> {
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    try {
      const thread = await this.host.threadManager.getThread(projectId, threadId)
      if (!thread) return false
      if (this.host.state.ovenChat.remote(thread)) {
        await this.host.ensureSession(projectId, threadId)
        return true
      }
      const driverId = thread.settings?.harnessId || DEFAULT_HARNESS
      if (driverId === 'opencode' && this.host.state.openCodeDriverIsV2) return false
      const account = await this.host.state.accountRegistry.resolveForProvider(
        driverId,
        thread.settings?.providerId,
        thread.settings?.accountId
      )
      const { driver, projectPath } = await this.host.resolve(
        projectId,
        driverId,
        threadId,
        account.id
      )
      if (!driver.warmSession) return false
      const sessionId = await this.host.ensureSession(projectId, threadId, driverId)
      await driver.warmSession(projectPath, sessionId)
      return true
    } catch (error) {
      Logger.dev('Harness warm-up was skipped:', error)
      return false
    }
  }

  /**
   * Live provider activity is authoritative evidence that its task is still
   * running. Repair stale terminal state so header, sidebar, and trace agree.
   *
   * Gated per session: a live turn streams tens of deltas a second, and every
   * repair reads the thread through the single-flight DB worker the whole UI
   * reads from, so a session that already reconciled inside the interval is
   * skipped instead of spending that worker's capacity again. A turn's first
   * delta finds no stamp and reconciles immediately, and the in-flight map is
   * still checked first, so an interval that expires during a slow repair never
   * queues a second one behind it.
   */
  reconcileWorkingThreadStatus(sessionId: string): Promise<void> {
    const existing = this.host.state.workingStatusReconciliations.get(sessionId)
    if (existing) return existing
    const reconciledAt = this.host.state.workingStatusReconciledAt.get(sessionId)
    if (
      reconciledAt !== undefined &&
      Date.now() - reconciledAt < WORKING_STATUS_RECONCILE_INTERVAL_MS
    ) {
      return Promise.resolve()
    }
    // Stamped on start, not on settle: a repair that outlives its own interval
    // must not be re-queued by the next delta while it is still running.
    this.stampWorkingStatusReconciliation(sessionId)
    const reconciliation = (async (): Promise<void> => {
      const info = this.host.sessionRegistry.get(sessionId)
      if (!info || info.ephemeral) return
      if (this.host.units['turns-sessions'].sessionAwaitsUserInput(sessionId)) return
      const assignmentDrafting = this.host.state.activeAssignmentDraftRuns.has(
        `${info.projectId}:${info.threadId}`
      )
      const expectedStatus: Extract<ThreadStatus, 'planning' | 'executing'> =
        assignmentDrafting || this.host.state.planningSessions.has(sessionId)
          ? 'planning'
          : 'executing'
      const thread = await this.host.threadManager.getThread(info.projectId, info.threadId)
      // Guard: only block a spurious working signal that arrives before the
      // known reset window. When retryAt is undefined or no scheduler record
      // exists, treat provider working as authoritative   this covers native
      // harness auto-retries and >6h/missing-window cases where the thread
      // has legitimately picked itself up but would otherwise stay paused.
      if (thread?.status === 'working-paused') {
        const pending = this.host.state.retryScheduler?.getPendingRetry(sessionId)
        const GRACE_MS = 30_000
        if (pending?.retryAt !== undefined && pending.retryAt > Date.now() + GRACE_MS) return
      }
      const assignmentChanged = thread
        ? await this.host.units['assignment'].reconcileWorkingAssignmentState(thread)
        : false
      if (thread && thread.status !== expectedStatus) {
        await this.host.threadManager.setStatus(info.projectId, info.threadId, expectedStatus)
      } else if (thread && assignmentChanged) {
        // Assignment state is persisted separately from its linked threads.
        // Rebroadcast after reconciliation so mounted coordinators immediately
        // reload the authoritative task status instead of retaining attention.
        broadcastThreadUpdate(thread)
      }
    })().finally(() => {
      this.host.state.workingStatusReconciliations.delete(sessionId)
    })
    this.host.state.workingStatusReconciliations.set(sessionId, reconciliation)
    return reconciliation
  }

  /**
   * Stamp this session's reconciliation start and keep the gate map bounded.
   *
   * `retireSessionState` drops the stamp with the rest of the session's state,
   * but a session removed by one of the narrower registry deletes would leave
   * its stamp behind for the life of the process, so the oldest entry gives way
   * once a few hundred sessions have been stamped. Losing a stamp only costs one
   * extra reconcile.
   */
  private stampWorkingStatusReconciliation(sessionId: string): void {
    const stamps = this.host.state.workingStatusReconciledAt
    if (stamps.size >= WORKING_STATUS_RECONCILE_MAX_SESSIONS && !stamps.has(sessionId)) {
      const oldest = stamps.keys().next().value
      if (oldest !== undefined) stamps.delete(oldest)
    }
    stamps.set(sessionId, Date.now())
  }

  /**
   * The target harness's own session for a thread, when the thread left it with
   * a resumable native transcript still on disk. This is the branch half of a
   * switch: adopting the record keeps the harness's transcript and prompt cache
   * alive, so the turn resumes instead of rebuilding. A record whose native
   * transcript is gone, or that never had one, is not adoptable, because
   * adopting it would pay a cold replay anyway.
   */
  async findParkedThreadSession(
    driver: HarnessDriver,
    projectPath: string,
    threadId: string
  ): Promise<{ sessionId: string; lastMessageId?: string } | null> {
    if (!driver.findThreadSession) return null
    try {
      const parked = await driver.findThreadSession(projectPath, threadId)
      if (!parked?.native) return null
      const held = await this.host.units['transcripts'].probeNativeHistory(
        driver,
        projectPath,
        parked.sessionId
      )
      if (held === false) return null
      return {
        sessionId: parked.sessionId,
        ...(parked.lastMessageId ? { lastMessageId: parked.lastMessageId } : {})
      }
    } catch (error) {
      Logger.dev('Parked harness session lookup failed:', error)
      return null
    }
  }

  /** Drop this process's in-flight turn state for a thread it just handed off. */
  detachThreadTurnBookkeeping(projectId: string, threadId: string): void {
    for (const info of this.host.sessionRegistry.values()) {
      if (info.projectId !== projectId || info.threadId !== threadId) continue
      info.activeTurnId = undefined
      info.activeTurnUserMessageId = undefined
      info.changedPaths = undefined
      info.preciseChangedPaths = undefined
      info.changeSources = undefined
      info.rejectedChangeSources = undefined
      info.userTouchedPaths = undefined
      info.openUnboundedTools = undefined
      info.unboundedWindowToolIds = undefined
      info.unboundedToolObserved = undefined
      info.unboundedWindowStart = undefined
    }
  }

  /** Record this process as the owner of the workflow `thread` belongs to. */
  async claimWorkflowOwnershipForThread(projectId: string, thread: Thread): Promise<void> {
    const coordinatorThreadId = await this.host.units['assignment'].workflowCoordinatorFor(
      projectId,
      thread
    )
    if (coordinatorThreadId === null) return
    await this.host.state.workflowOwnership.claim(projectId, coordinatorThreadId)
  }

  /**
   * Resume regular threads that RestartRecoveryService flagged as interrupted
   * by an app closure or unknown issue. Each eligible thread receives an
   * internal "Continue" through the normal sendPrompt pipeline so its persisted
   * harness session picks up where it stopped and the broadcast status flips
   * the sidebar back to "working". Sr. Engineer coordinators and orchestration
   * children are intentionally skipped   their owner workflows (assignments,
   * achievement loops) are resumed by `resumePendingWork`. Gated by the
   * "Resume work on restart" setting.
   *
   * `recovered` is already filtered by turn ownership, so this needs no
   * cross-instance gate of its own: it can only name turns whose owning process
   * is gone.
   */
  async resumeRecoveredThreads(recovered: Thread[]): Promise<void> {
    const config = await this.host.storage.getConfig()
    for (const thread of recovered) {
      try {
        if (this.host.state.ovenChat.remote(thread)) {
          await this.host.ensureSession(thread.projectId, thread.id)
          continue
        }
        if (config.resumeWorkOnRestart === false) {
          // The pre-crash turn is about to stay stopped for good, and its
          // provider never reported it, so its streamed work is recovered into
          // the transcript before anything else can move past it.
          await this.host.units['messages-write'].persistStreamedTurnWork(
            thread.projectId,
            thread.id,
            thread.sessionId ?? null
          )
          continue
        }
        const resumed = await this.resumeThreadFromPersistedSession(thread)
        if (!resumed) {
          // A resume the engine refused (a refused latch, a missing session, a
          // dead harness) leaves the same gap as a stop without an idle.
          await this.host.units['messages-write'].persistStreamedTurnWork(
            thread.projectId,
            thread.id,
            thread.sessionId ?? null
          )
        }
      } catch (error) {
        // Leave the thread in its interrupted state; the user can still Retry manually.
        Logger.error('Recovered thread resume failed (non-fatal):', {
          projectId: thread.projectId,
          threadId: thread.id,
          error: rawErrorMessage(error)
        })
      }
    }
  }

  /**
   * Continue one thread's persisted harness session through the normal
   * sendPrompt pipeline.
   *
   * This is the single resumption path shared by restart recovery and a
   * cross-instance transfer, so the two can never drift apart in what they
   * skip or how they resume. It returns whether a prompt was actually
   * dispatched, which lets a caller that must not silently do nothing (a
   * transfer) report the refusal instead of leaving the thread interrupted.
   *
   * `force` is set by a transfer: the owning instance has already stopped the
   * run and released the thread, so this process's own busy probe cannot see it
   * and a stale user-stop latch must not veto the explicit hand-off.
   */
  async resumeThreadFromPersistedSession(
    thread: Thread,
    options: {
      force?: boolean
      note?: string
      allowAgentOwnedThread?: boolean
      onBusy?: () => void
    } = {}
  ): Promise<boolean> {
    const force = options.force === true
    if (thread.archived) return false
    if (thread.assignmentRole === 'coordinator' || thread.achievementRole === 'coordinator') {
      return false
    }
    // An agent-owned worker thread (a pawn) is normally left to the agent run
    // that owns it. A transfer resumes it explicitly, because the release
    // stopped it on the departing instance and nothing else would restart it.
    if (!options.allowAgentOwnedThread && isOrchestrationChildThread(thread)) return false
    if (!thread.settings || !thread.sessionId) return false
    // A deliberate user stop before the restart vetoes the hidden Continue;
    // the user can still resume by hand (Retry or any prompt).
    if (!force && (await this.host.threadManager.wasStoppedByUser(thread.projectId, thread.id))) {
      Logger.info('Recovered-thread resume suppressed: the user stopped this thread', {
        projectId: thread.projectId,
        threadId: thread.id
      })
      return false
    }
    const current = this.host.sessionStatuses.get(thread.sessionId)
    if (current?.state === 'working' || current?.state === 'waiting') return false
    // The in-memory status map is empty right after a restart, but the
    // harness process may have survived it and still be running the
    // pre-restart turn. Resuming a live session spawns a second concurrent
    // run that interleaves outputs and derails both turns, so probe the
    // driver first and leave genuinely-busy sessions alone (their events
    // keep flowing and will complete the turn normally).
    if (!force && thread.sessionHarnessId) {
      try {
        const driver = await this.host.resolve(thread.projectId, thread.sessionHarnessId, thread.id)
        if (
          driver.driver.isSessionBusy &&
          (await driver.driver.isSessionBusy(driver.projectPath, thread.sessionId))
        ) {
          options.onBusy?.()
          return false
        }
      } catch (error) {
        // Driver unavailable or probe failed   resume anyway (legacy path).
        Logger.dev('Recovered-thread busy probe skipped:', {
          threadId: thread.id,
          error: rawErrorMessage(error)
        })
      }
    }
    const activeSpec = await this.host.units['spec'].getActiveSpec(thread.projectId, thread.id)
    const resumesSpecContract = activeSpec?.status === 'approved' && !thread.auditState
    // Sub-agents the closure killed are closed before the turn continues: their
    // cards cannot keep claiming to be running, and the note below is what tells
    // the agent which of them produced nothing.
    //
    // A transfer is the one resume whose workers were not killed by a closure:
    // the release handed them over with their session files, so closing their
    // cards here would report as lost the exact work this resume is continuing.
    // Restart recovery, which has no hand-off, still closes them.
    const interruptedSubagents = force ? '' : await this.settleInterruptedSubagents(thread)
    const continuation = await this.host.units['turns'].continuationTurnRequest(
      thread.projectId,
      thread.id,
      resumesSpecContract ? SPEC_CONTRACT_CONTINUATION_PROMPT : 'Continue'
    )
    // A transfer can carry something the persisted request cannot say: what the
    // move did to the workers this thread was running. It rides the same turn
    // rather than a second one, so the agent sees it before it decides what
    // finished and what failed.
    const mergedNote = [interruptedSubagents, options.note].filter(Boolean).join('\n\n')
    const continuationText = mergedNote
      ? withHandedOffWorkersNote(continuation.text, mergedNote)
      : continuation.text
    await this.host.sendPrompt(
      thread.projectId,
      thread.id,
      validateThreadSettings(thread.settings),
      continuationText,
      continuation.attachments,
      resumesSpecContract ? 'implement' : undefined,
      createMessageId(),
      undefined,
      continuation.references,
      continuation.projectReferences,
      'internal'
    )
    return true
  }

  /**
   * Close the sub-agents an interrupted run left running.
   *
   * A nested sub-agent owns no thread and no process of its own: it is a session
   * inside the harness process its parent turn runs in, so an app closure kills
   * it silently. Nothing in the harness reports that, and the card stayed
   * `running` forever, which is exactly what made the parent come back believing
   * its delegation was still in flight. This corrects the transcript and hands
   * back the note that tells the agent what happened.
   *
   * Only `nested` cards are closed here: a pawn is a real thread, so it is
   * resumed as a thread instead (see `resumeTransferredPawns`).
   */
  private async settleInterruptedSubagents(thread: Thread): Promise<string> {
    let messages: AgentMessage[]
    let workers: readonly HandedOffWorker[]
    try {
      messages = await this.host.threadManager.loadMessages(thread.projectId, thread.id)
      workers = runningWorkers(messages)
    } catch (error) {
      Logger.dev('Interrupted sub-agent reconcile skipped:', {
        threadId: thread.id,
        error: rawErrorMessage(error)
      })
      return ''
    }
    const nested = workers.filter((worker) => worker.kind === 'nested')
    if (nested.length === 0) return ''
    const endedAt = Date.now()
    const correctedParts: Extract<AgentMessage['parts'][number], { type: 'subagent' }>[] = []
    const correctedMessages: AgentMessage[] = []
    for (const message of messages) {
      let changed = false
      const parts = message.parts.map((part) => {
        if (
          part.type !== 'subagent' ||
          part.activity.pawn === true ||
          (part.activity.status !== 'running' && part.activity.status !== 'pending')
        ) {
          return part
        }
        changed = true
        const time = part.activity.time ?? { start: endedAt }
        const corrected = {
          ...part,
          activity: {
            ...part.activity,
            status: 'error' as const,
            error: ChatEngineThreadLifecycle.INTERRUPTED_SUBAGENT_ERROR,
            time: { ...time, end: endedAt }
          }
        }
        correctedParts.push(corrected)
        return corrected
      })
      if (changed)
        correctedMessages.push({ ...message, parts, completedAt: message.completedAt ?? endedAt })
    }
    if (correctedMessages.length > 0) {
      try {
        await this.host.threadManager.upsertMessages(thread.projectId, thread.id, correctedMessages)
      } catch (error) {
        Logger.dev('Interrupted sub-agent cards could not be corrected:', {
          threadId: thread.id,
          error: rawErrorMessage(error)
        })
      }
      if (thread.sessionId) {
        for (const part of correctedParts) {
          this.host.broadcast({
            type: 'message.part.updated',
            sessionId: thread.sessionId,
            part
          })
        }
      }
    }
    return interruptedSubagentsNote(nested)
  }

  async resolveThreadPath(projectId: string, threadId: string): Promise<string> {
    const projectPath = await this.host.units['turns'].resolveProjectPath(projectId)
    const thread = await this.host.threadManager.getThread(projectId, threadId)
    if (!thread) throw new Error(`Thread not found: ${threadId}`)

    // A task bound to a project works in that project's scope, not in the
    // assistant's own storage. The resolver is the same authority every project
    // thread uses, and it fails closed: an unhealthy scope throws rather than
    // silently leaving the run in `assistant-cwd`, which is the one outcome the
    // app must never produce.
    if (thread.boundScope) {
      const bound = thread.boundScope
      const resolved = await this.host.scopeRoots?.resolveCompatibilityRoot(
        bound.projectId,
        bound.scopeBucketId
      )
      if (!resolved) {
        throw new Error(
          `Scope ${bound.scopeBucketId} of project ${bound.projectId} has no usable checkout`
        )
      }
      return resolved
    }

    // An assistant behaves like a project, so every task in it works inside its own
    // `assistant-cwd/<assistantId>/` root and keeps its artifacts there. A
    // assistant-less task gets `assistant-cwd/<threadId>/` so it still lives under
    // the assistant root without colliding with any assistant. The file tree
    // resolves the very same directory through `assistantThreadWorkspaceDirectory`.
    if (projectId === ASSISTANT_SPACE_ID) {
      const assistantDirectory = assistantThreadWorkspaceDirectory(threadId, thread.assistantId)
      await this.host.storage.ensureDirectory(assistantDirectory)
      return this.host.storage.resolve(assistantDirectory)
    }

    // A standalone (inbox) chat owns `chats-cwd/<threadId>/`: one directory per
    // conversation, and the very same root its file tree mounts, so a file the
    // session writes is a file the tree can show. Resolving to the shared
    // `chats-cwd` root instead puts every chat's scratch in one directory and
    // leaves that scratch unreachable from the tree the chat displays.
    if (projectId === INBOX_PROJECT_ID) {
      const chatDirectory = chatThreadWorkspaceDirectory(threadId)
      await this.host.storage.ensureDirectory(chatDirectory)
      return this.host.storage.resolve(chatDirectory)
    }

    // A browser tab's agent chat owns `browser-cwd/<threadId>/`, and the tab's
    // conversation thread is named after the tab, so one tab owns one directory
    // for the life of its conversation. Resolving to the shared `browser-cwd`
    // root instead puts every tab's scratch in one directory, where one tab's
    // files are visible to the next.
    if (projectId === GLOBAL_BROWSER_PROJECT_ID) {
      const browserDirectory = browserThreadWorkspaceDirectory(threadId)
      await this.host.storage.ensureDirectory(browserDirectory)
      return this.host.storage.resolve(browserDirectory)
    }

    // The scope resolver is authoritative for threads in a scope; a stale
    // persisted directory never wins, and unhealthy managed scopes fail
    // closed instead of silently operating on the project root.
    if (this.host.scopeRoots && thread.scopeBucketId) {
      const resolved = await this.host.scopeRoots.resolveCompatibilityRoot(
        projectId,
        thread.scopeBucketId
      )
      if (resolved) return resolved
    }

    const workingDirectory = thread.workingDirectory.trim()
    if (!workingDirectory) return projectPath
    return isAbsolute(workingDirectory)
      ? resolve(workingDirectory)
      : resolve(projectPath, workingDirectory)
  }

  /**
   * Drop the human gates still parked on one thread when there is no session to
   * abort by id.
   *
   * The question and permission queues are keyed by session, so a thread whose
   * binding was never written has no key to clear them with. They are also the
   * only things that can hold a thread open with no run behind it, so a Stop
   * reaching this path has to reach them by thread instead of returning early.
   * Questions go through `finalizePendingQuestion` so the card is closed and the
   * resolution is broadcast exactly as it is for any other resolution; the
   * permission queue is cleared the way its own teardown clears it, leaving the
   * status write that follows as the signal a card re-reads against.
   */
  releaseParkedThreadGates(projectId: string, threadId: string): void {
    for (const [requestId, pending] of this.host.pendingQuestions) {
      if (pending.request.projectId !== projectId || pending.request.threadId !== threadId) continue
      this.host.units['questions'].finalizePendingQuestion(
        requestId,
        'dismissed',
        pending.request.answers
      )
    }
    for (const [requestId, pending] of this.host.state.pendingPermissions) {
      if (pending.session.projectId !== projectId || pending.session.threadId !== threadId) continue
      this.host.state.pendingPermissions.delete(requestId)
      this.host.broadcast({
        type: 'permission.replied',
        sessionId: pending.request.sessionId,
        requestId,
        reply: 'reject'
      })
    }
  }

  /**
   * Read a thread's durable working-trace log off the main process.
   *
   * The walk decodes and parses an append-only file that grows with the whole
   * thread. Even chunked, doing that on the main process put every thread open
   * behind it and competed with the IPC, permission, and stream writes landing
   * at the same moment. The background I/O worker owns the walk now; the main
   * process only receives what the fold needs. The newest turn is read backwards
   * from the end of the log, so the cost follows that turn instead of the
   * thread's entire history, and a closed span is read only when a caller asks
   * for one.
   */
  async readTurnStreamOffThread(
    streamPath: string,
    fromByte: number,
    size: number,
    windowStartTs: number | undefined,
    windowEndTs?: number
  ): Promise<TurnStreamLogRead> {
    try {
      if (windowStartTs !== undefined && windowEndTs === undefined) {
        return await backgroundIo<TurnStreamLogRead>({
          kind: 'turn-stream-tail',
          path: this.host.storage.resolve(streamPath),
          size,
          windowStartTs
        })
      }
      return await backgroundIo<TurnStreamLogRead>({
        kind: 'turn-stream-range',
        path: this.host.storage.resolve(streamPath),
        fromByte,
        size,
        ...(windowStartTs === undefined ? {} : { windowStartTs }),
        ...(windowEndTs === undefined ? {} : { windowEndTs })
      })
    } catch {
      // A worker that cannot start must never make a trace unreadable: the walk
      // itself is chunked and yields, so the fallback is slower, not blocked.
      return readTurnStreamLog(
        storageTurnStreamSource(this.host.storage, streamPath),
        fromByte,
        size,
        windowStartTs,
        windowEndTs
      )
    }
  }

  /**
   * Drop one thread's durable stream log with the thread.
   *
   * The deletion removes the whole thread directory, so a parse cache keyed by
   * the path would outlive the file, and a fire-and-forget append queued before
   * the delete would recreate the directory after it. The tombstone makes the
   * late append a no-op and the drain lets the writes already queued land before
   * the directory is removed.
   */
  async forgetThreadStream(projectId: string, threadId: string): Promise<void> {
    const streamPath = turnStreamPath(projectId, threadId)
    this.host.state.turnStreamCache.delete(streamPath)
    this.host.state.deletedTurnStreams.add(streamPath)
    await this.host.storage.drainRaw(streamPath).catch((error: unknown) => {
      Logger.dev('Turn stream drain failed:', error)
    })
  }

  /** Surface a transcript failure to every known session binding for the thread. */
  async broadcastThreadSessionError(
    projectId: string,
    threadId: string,
    sourceSessionId: string,
    issue: AgentProviderIssue
  ): Promise<void> {
    if (issue.kind === 'network' && !this.host.state.userAbortedSessions.has(sourceSessionId)) {
      this.host.units['runtime-connectivity'].enterRetryWait(sourceSessionId, issue, issue.message)
      return
    }
    const sessionIds = new Set<string>([sourceSessionId])
    for (const [registeredSessionId, registered] of this.host.sessionRegistry) {
      if (registered.projectId === projectId && registered.threadId === threadId) {
        sessionIds.add(registeredSessionId)
      }
    }
    try {
      const thread = await this.host.threadManager.getThread(projectId, threadId)
      if (thread?.sessionId) sessionIds.add(thread.sessionId)
    } catch (error) {
      Logger.error('Current thread session lookup failed:', error)
    }

    for (const sessionId of sessionIds) {
      this.host.sessionStatuses.set(sessionId, { state: 'error', issue })
      this.host.broadcast({
        type: 'session.error',
        sessionId,
        error: issue.message,
        issue
      })
      await this.host.units['runtime-connectivity'].scheduleAutomaticRetry(sessionId, issue)
    }
    this.host.broadcast({
      type: 'thread.error',
      sessionId: sourceSessionId,
      projectId,
      threadId,
      issue
    })
  }

  /** Repair stale working rows for scheduler-restored retries so UI shows Waiting to retry immediately on launch. */
  async repairPendingRetryThreadStatuses(): Promise<void> {
    if (
      this.host.units['runtime-connectivity'].deferAutomaticResumeToLiveInstance(
        'paused retry statuses'
      )
    )
      return
    const scheduler = this.host.state.retryScheduler
    // 1) Repair threads that have a persisted scheduler pending (finite retryAt)   original path.
    if (scheduler) {
      try {
        const pending = scheduler as unknown as {
          pending: Map<string, { projectId: string; threadId: string }>
        }
        const map = pending.pending
        if (map && map.size > 0) {
          for (const record of map.values()) {
            try {
              const thread = await this.host.threadManager.getThread(
                record.projectId,
                record.threadId
              )
              if (!thread) continue
              if (
                await this.host.threadManager.wasStoppedByUser(record.projectId, record.threadId)
              ) {
                // The user stopped this thread; the ledger was supposed to be
                // clean already, but a concurrent write raced the stop. Drop.
                this.host.state.retryScheduler?.dropThread(record.threadId)
                continue
              }
              if (thread.status === 'working-paused') continue
              if (!['planning', 'executing', 'working-paused'].includes(thread.status)) continue
              const updated = await this.host.threadManager.setStatus(
                record.projectId,
                record.threadId,
                'working-paused',
                { read: false }
              )
              broadcastThreadUpdate(updated)
            } catch (error) {
              Logger.dev('Pending retry repair skipped:', error)
            }
          }
        }
      } catch (error) {
        Logger.dev('Pending retry repair (scheduler map) skipped:', error)
      }
    }

    // 2) Repair orphaned working threads that never got a scheduler record (missing/beyond-6h retryAt,
    // stale rows from before the fix, or off-first-page threads like ba9a2c59...). Scan DB directly
    // so pagination cannot hide them, and infer a usage-reset wait from the last persisted error.
    try {
      const activeRows = this.host.database.all<{
        id: string
        project_id: string
        session_id: string | null
        status: string
      }>(
        `SELECT id, project_id, session_id, status FROM threads WHERE archived = 0 AND status IN ('planning', 'executing')`
      )
      if (!activeRows || activeRows.length === 0) return
      for (const row of activeRows) {
        // Already covered by scheduler pending   skip to avoid duplicate work.
        if (row.session_id && scheduler?.getPendingRetry(row.session_id)) continue
        try {
          const thread = await this.host.threadManager.getThread(row.project_id, row.id)
          if (!thread) continue
          if (thread.status === 'working-paused') continue
          // A user-stopped thread is never relabelled to working-paused, and
          // never re-armed by this scan: its stop intent outranks the stale
          // persisted error text.
          if (await this.host.threadManager.wasStoppedByUser(row.project_id, row.id)) continue
          // Only threads that still look actively working should be considered.
          if (!['planning', 'executing'].includes(thread.status)) continue

          // Look for the last persisted provider error for this thread.
          let lastError: string | null = null
          try {
            const errorRow = this.host.database.get<{ error: string | null }>(
              `SELECT error FROM agent_messages WHERE thread_id = ? AND error IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
              row.id
            )
            if (errorRow?.error) lastError = errorRow.error
          } catch {
            // Message table may be empty or missing   fall through to next check.
          }

          // Fallback: also check in-memory session status if present (fresh failure before DB flush).
          if (!lastError && row.session_id) {
            const liveIssue =
              this.host.sessionStatuses.get(row.session_id)?.state === 'error'
                ? ((
                    this.host.sessionStatuses.get(row.session_id) as {
                      issue?: { message?: string }
                    }
                  )?.issue?.message ?? null)
                : this.host.sessionStatuses.get(row.session_id)?.state === 'waiting'
                  ? ((
                      this.host.sessionStatuses.get(row.session_id) as {
                        issue?: { message?: string }
                      }
                    )?.issue?.message ?? null)
                  : null
            if (liveIssue) lastError = liveIssue
          }

          if (!lastError) continue
          const kind = classifyProviderIssue(lastError)
          const retryable = kind !== 'billing'
          // Treat quota/rate_limit/provider_unavailable(retryable) as a retry-paused wait,
          // even when retryAt was never derived   this covers ba9a2c59... (>6h/missing retryAt).
          if (!isUsageResetWaitIssue({ kind, retryable })) continue

          // A rate limit with no provider reset time is repaired onto the same
          // short cooldown schedule an in-flight retry uses. Once the six steps
          // are spent the thread stays stopped instead of being re-armed for an
          // hour on a blind wait.
          const cooldown =
            scheduler && kind === 'rate_limit'
              ? scheduler.reserveRateLimitCooldown(row.id)
              : undefined
          if (kind === 'rate_limit' && !cooldown) continue

          const updated = await this.host.threadManager.setStatus(
            row.project_id,
            row.id,
            'working-paused',
            { read: false }
          )
          broadcastThreadUpdate(updated)
          // The row previously had no scheduler record at all   give it a real
          // fallback timer instead of leaving the card "waiting" with nothing
          // to auto-resume it.
          if (scheduler && row.session_id) {
            const trackedRepair = await scheduler.track({
              sessionId: row.session_id,
              projectId: row.project_id,
              threadId: row.id,
              harnessId: thread.sessionHarnessId ?? thread.settings?.harnessId ?? 'unknown',
              retryAt:
                cooldown?.retryAt ??
                Date.now() +
                  (kind === 'provider_unavailable'
                    ? TRANSIENT_PROVIDER_RETRY_MS
                    : USAGE_RESET_FALLBACK_RETRY_MS),
              ...(cooldown ? { retryCooldown: true, cooldownAttempt: cooldown.attempt } : {}),
              issueKind: kind,
              issueMessage: lastError
            })
            // A user-stopped thread is never re-armed by the repair scan: the
            // status write above already stayed off it, so nothing else to do.
            if (!trackedRepair) continue
          }
          Logger.info('Repaired orphaned working thread to Waiting to retry', {
            projectId: row.project_id,
            threadId: row.id,
            kind
          })
        } catch (error) {
          Logger.dev('Orphaned working repair skipped:', error)
        }
      }
    } catch (error) {
      Logger.dev('Orphaned working scan skipped:', error)
    }
  }

  /**
   * Re-run an assistant task on the model its assistant just fell back to.
   *
   * A fallback is not a provider window: no retry ledger entry is written and
   * the thread is never parked `working-paused`, which is exactly why routing
   * the fallback through the scheduler's resume did nothing. That resume admits
   * only a thread paused on a tracked wait and silently drops everything else,
   * so the model was written onto the thread while the run stayed failed on the
   * dead one. This sends the continuation the way a manual retry does, through
   * the settings the fallback just persisted, so a fallback that also changes
   * harness cold-starts on the new runtime deliberately instead of vanishing.
   */
  async resumeAssistantFallback(input: {
    projectId: string
    threadId: string
    sessionId: string
  }): Promise<AssistantFallbackResumeOutcome> {
    const thread = await this.host.threadManager.getThread(input.projectId, input.threadId)
    if (!thread || thread.archived || !thread.settings) return 'refused'
    // A thread bound to another session has already moved on to a newer turn,
    // and that turn owns what happens next.
    if (thread.sessionId !== input.sessionId) return 'refused'
    if (this.host.sessionStatuses.get(input.sessionId)?.state === 'working') return 'busy'
    if (await this.host.threadManager.wasStoppedByUser(thread.projectId, thread.id)) {
      Logger.info('Assistant model fallback suppressed: the user stopped this thread', {
        projectId: thread.projectId,
        threadId: thread.id
      })
      return 'refused'
    }
    // A question card is blocking this thread. Resuming a fallback would dispatch
    // a fresh turn, rewrite the row from `awaiting_approval` back to `executing`,
    // and leave the card waiting while the rail only reported work in progress:
    // exactly the state in which a question is missed. The card is the next move
    // and the answer's own resume path reopens the run.
    if (threadHasPendingQuestion(this.host.pendingQuestions, thread.projectId, thread.id)) {
      Logger.info('Assistant model fallback suppressed: the thread is waiting on a question', {
        projectId: thread.projectId,
        threadId: thread.id
      })
      return 'refused'
    }
    // The failed session's wait is over. A ledger record, a watchdog or a live
    // error status left behind by the failure would veto the fresh turn exactly
    // as the scheduler's own resume is vetoed, leaving the fallback with
    // nothing to do.
    this.host.state.retryScheduler?.clear(input.sessionId)
    this.host.units['turns-sessions'].clearSessionWatchdog(input.sessionId)
    const current = this.host.sessionStatuses.get(input.sessionId)
    if (current?.state === 'error' || current?.state === 'waiting') {
      this.host.sessionStatuses.delete(input.sessionId)
    }
    Logger.info('Assistant task resuming on its fallback model', {
      projectId: thread.projectId,
      threadId: thread.id,
      harnessId: thread.settings.harnessId,
      providerId: thread.settings.providerId,
      modelId: thread.settings.modelId,
      previousHarnessId: thread.sessionHarnessId ?? null
    })
    let busy = false
    const dispatched = await this.resumeThreadFromPersistedSession(thread, {
      onBusy: () => {
        busy = true
      }
    })
    if (busy) return 'busy'
    return dispatched ? 'dispatched' : 'refused'
  }

  /**
   * Resume a thread whose usage window reset. Sends an internal "Continue"
   * through the normal sendPrompt pipeline (mirroring the manual Retry action)
   * so the agent picks up from its existing session and context. Skipped when
   * the thread is gone, its session moved on, or the harness is already active.
   * The request the failed turn was answering rides along, because a session
   * replaced in the meantime holds no memory of it.
   */
  async continueScheduledThread(record: PendingRetryRecord): Promise<void> {
    const projectId = validateEntityId(record.projectId, 'Project ID')
    const threadId = validateEntityId(record.threadId, 'Thread ID')
    const { sessionId } = record
    // A nested sub-agent is not its thread's session, so the thread resume below
    // would refuse it. Its own child resume is the manual retry path: send the
    // continuation into the child session the harness already owns.
    const childOwner = this.host.state.childSessionOwners.get(sessionId)
    if (childOwner?.parentSessionId !== undefined) {
      if (await this.host.threadManager.wasStoppedByUser(projectId, threadId)) {
        this.host.state.retryScheduler?.clear(sessionId)
        this.host.state.retryScheduler?.resumed(sessionId)
        return
      }
      this.host.state.retryScheduler?.clear(sessionId)
      updateRetryWakeWindow(sessionId, null)
      await this.host.units['assignment-workers'].retryChildSession(projectId, threadId, sessionId)
      return
    }
    const thread = await this.host.threadManager.getThread(projectId, threadId)
    if (
      !thread ||
      thread.archived ||
      !thread.sessionId ||
      thread.sessionId !== sessionId ||
      thread.status !== 'working-paused'
    ) {
      // The shared row must still be paused on a retry. A sibling can finish
      // the same session while this process retains an old in-memory wait.
      // The thread moved on (a newer session, an archive, a delete). This wait
      // can never be admitted, and leaving it in the ledger turns every tick
      // into a no-op attempt for a thread that is no longer waiting.
      if (this.host.state.retryScheduler?.getPendingRetry(sessionId) === record) {
        this.host.state.retryScheduler.clear(sessionId)
      }
      this.host.state.retryScheduler?.resumed(sessionId)
      return
    }
    const current = this.host.sessionStatuses.get(sessionId)
    if (current?.state === 'working') return
    if (record.issueKind === 'network') {
      if (!this.host.units['runtime-connectivity'].deviceOnline()) {
        // The link the resume was armed on is gone again. Keep the wait and
        // re-verify connectivity: firing the rest of a reconnect queue against
        // a flapping network is what turns a recovery into a stampede.
        this.host.state.connectivity?.invalidate('connection wait resume attempted offline')
        throw new Error('Device disconnected before thread recovery')
      }
      const info = this.host.sessionRegistry.get(sessionId)
      const driver = info
        ? this.host.units['turns-dispatch'].driverForRuntime(info.driverId, info.accountId)
        : undefined
      if (
        driver?.isSessionBusy &&
        info &&
        (await driver.isSessionBusy(info.projectPath, sessionId))
      )
        return
    }
    // A waiting session is the retry-wait we are resuming   clear the waiting
    // card so the scheduled Continue can transition working-paused → working.
    if (current?.state === 'waiting' || current?.state === 'error') {
      this.host.sessionStatuses.delete(sessionId)
      this.host.state.retryScheduler?.clear(sessionId)
      updateRetryWakeWindow(sessionId, null)
      this.host.units['turns-sessions'].clearSessionWatchdog(sessionId)
    }
    if (thread.assignmentRole === 'coordinator' && thread.assignmentId) {
      const assignment = await this.host.state.assignmentEngine.getActive(projectId, threadId)
      const hasFailedWorker = assignment?.content.tasks.some(
        (task) =>
          task.owner === 'worker' &&
          task.status === 'attention' &&
          task.report?.status === 'failed' &&
          task.threadId
      )
      if (assignment && hasFailedWorker) {
        await this.host.units['assignment'].resumeAssignmentAttentionInternal(projectId, threadId)
        return
      }
    }
    const driverId = record.harnessId || thread.settings?.harnessId || DEFAULT_HARNESS
    const settings = validateThreadSettings(
      thread.settings ?? {
        harnessId: driverId,
        providerId: '',
        modelId: '',
        thinkingLevel: 'medium',
        inferenceMode: 'normal',
        permissionLevel: 'auto_review',
        loopMode: false,
        fileSystemMode: false
      }
    )
    // A scheduled resume continues the turn that already failed, so it must
    // land on the exact harness and session that produced it. Any other
    // runtime retires that session and starts a cold conversation from the
    // engine's mirror: it changes the thing running underneath the thread and
    // pays for the whole history again, which is never what a retry means.
    // Nothing below may do that silently, so a resume that can no longer
    // continue its own session is refused and surfaced instead of dispatched.
    const registryInfo = this.host.sessionRegistry.get(sessionId)
    const ownerHarnessId = registryInfo?.driverId ?? thread.sessionHarnessId ?? driverId
    if (settings.harnessId !== ownerHarnessId) {
      await this.refuseScheduledResume(
        projectId,
        threadId,
        sessionId,
        ownerHarnessId,
        `The turn this retry continues was running on ${ownerHarnessId}, but the thread is now set to ${settings.harnessId}. Resuming it automatically would leave the ${ownerHarnessId} session behind and start a new conversation with none of its context, so the retry was stopped. Retry the thread yourself to switch harness deliberately.`
      )
      return
    }
    const ownerAccountId = thread.sessionAccountId ?? registryInfo?.accountId
    if (settings.accountId && ownerAccountId && settings.accountId !== ownerAccountId) {
      const ownerAccountResolvable =
        await this.host.state.accountRegistry.isResolvableAccountId(ownerAccountId)
      if (ownerAccountResolvable) {
        await this.refuseScheduledResume(
          projectId,
          threadId,
          sessionId,
          ownerHarnessId,
          `The session this retry continues belongs to another ${ownerHarnessId} account. Resuming it automatically would replace that account's session and start a new conversation, so the retry was stopped. Retry the thread yourself to move it to the other account.`
        )
        return
      }
    }
    // The harness store is the only proof the session can be resumed. A record
    // that is gone (deleted elsewhere, pruned, or never written) would make the
    // resume cold-start a replacement and bill the whole history again, so the
    // wait ends here with a visible reason instead.
    const { driver: resumeDriver, projectPath } = await this.host.resolve(
      projectId,
      ownerHarnessId,
      threadId,
      settings.accountId
    )
    const sessionStorePresent = resumeDriver.hasSessionRecord
      ? await resumeDriver.hasSessionRecord(projectPath, sessionId).catch(() => true)
      : true
    if (!sessionStorePresent) {
      await this.refuseScheduledResume(
        projectId,
        threadId,
        sessionId,
        ownerHarnessId,
        `The ${ownerHarnessId} session this retry was waiting on is no longer available, so resuming it would start a new conversation with none of this thread's context. The retry was stopped; send a new message when you want to continue.`
      )
      return
    }
    const continuation = await this.host.units['turns'].continuationTurnRequest(
      projectId,
      threadId,
      'Continue'
    )
    await this.host.sendPrompt(
      projectId,
      threadId,
      settings,
      continuation.text,
      continuation.attachments,
      undefined,
      createMessageId(),
      undefined,
      continuation.references,
      continuation.projectReferences,
      'internal'
    )
  }

  /**
   * End a scheduled resume that can no longer continue its own session.
   *
   * The wait is dropped so no later tick retries it, and the thread is parked
   * on a visible failure that names the reason. Dispatching anyway is the one
   * outcome this must never produce: a different harness or a session the
   * store no longer holds would dispose of the failed turn's runtime and bill
   * the user for a conversation it rebuilt from a mirror.
   */
  private async refuseScheduledResume(
    projectId: string,
    threadId: string,
    sessionId: string,
    harnessId: string,
    message: string
  ): Promise<void> {
    this.host.state.retryScheduler?.clear(sessionId)
    this.host.units['turns-sessions'].clearSessionWatchdog(sessionId)
    Logger.info('Scheduled resume stopped: it can no longer continue its own session', {
      projectId,
      threadId,
      sessionId,
      harnessId
    })
    await this.broadcastThreadSessionError(projectId, threadId, sessionId, {
      kind: 'unknown',
      message,
      harnessId,
      retryable: false
    })
    const updated = await this.host.threadManager.setStatus(projectId, threadId, 'failed', {
      read: false,
      error: message
    })
    broadcastThreadUpdate(updated)
  }

  /**
   * The thread an idle finalization still owns, or null once a newer turn has
   * superseded it.
   *
   * `onSessionIdle` captures the thread when the idle arrives and then spends
   * seconds loading the transcript, stamping parts, and validating output. A
   * provider failure inside that window is handled immediately and, on an
   * assistant task, moves the assistant onto its next model on a replacement
   * session. This finalization still holds the failed session and the settings
   * that turn ran with, and issuing its own continuation from that snapshot is
   * what made an assistant model fallback resume fail: the late continuation
   * wrote the failed model back, the harness-switch path released the
   * fallback's live session as orphaned, and the fallback's own send then ran
   * against a session that no longer existed.
   *
   * Only the engine's own thread-bound turns reach the idle finalizer (every
   * auxiliary session registers ephemeral and returns before it), so the
   * thread's bound session is the honest test of ownership. Once it is some
   * other session, a fallback resume, a harness switch, or a newer user turn
   * owns the thread and this finalization must not act on it.
   */
  async idleTurnThread(info: SessionInfo, sessionId: string): Promise<Thread | null> {
    // Another turn already owns this session. A fallback resume that kept the
    // same session marks it working, and one whose send is still dispatching
    // holds the thread's resume claim.
    if (this.host.sessionStatuses.get(sessionId)?.state === 'working') return null
    if (this.host.state.assistantFallbackResumes.has(`${info.projectId}:${info.threadId}`))
      return null
    try {
      const thread = await this.host.threadManager.getThread(info.projectId, info.threadId)
      if (!thread || thread.archived) return null
      // A thread bound to a different session has already moved on. A thread
      // whose binding was cleared (an account removal, for example) has no
      // live turn to protect and still needs this finalization to settle it.
      if (thread.sessionId && thread.sessionId !== sessionId) return null
      return thread
    } catch (error) {
      Logger.dev('Idle finalization ownership check failed:', {
        projectId: info.projectId,
        threadId: info.threadId,
        sessionId,
        error: rawErrorMessage(error)
      })
      return null
    }
  }

  /**
   * The turn-owning thread family: the thread itself plus every orchestration
   * descendant (worker sub-agent threads it dispatched). Checkpoint work done
   * by these threads belongs to the parent's turn instead of counting as
   * foreign concurrent edits.
   */
  async selfFamilyThreadIds(projectId: string, threadId: string): Promise<Set<string>> {
    const ids = new Set([threadId])
    try {
      for (const id of await this.host.threadManager.listDescendantThreadIds(projectId, threadId)) {
        ids.add(id)
      }
    } catch (error) {
      Logger.dev('Sub-agent thread lookup failed:', error)
    }
    return ids
  }
}
