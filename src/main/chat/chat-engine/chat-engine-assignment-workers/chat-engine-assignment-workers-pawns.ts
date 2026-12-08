import { randomInt } from 'crypto'
import { Logger } from '../../../system/logger'
import {
  PAWN_DEFAULT_PERMISSION_LEVEL,
  PAWN_DEFAULT_THINKING_LEVEL
} from '../../../../lib/pawn-tools'
import { PAWN_AGENT_CONTRACT } from '../../../../lib/agent-behavior'
import { DEFAULT_HARNESS } from '../../../../lib/harness-default'
import { isUnrestrictedLevel } from '../../../../lib/permission-level'
import { isPawnWorkerThread } from '../../thread-transfer-service/thread-transfer-workers'
import { validateEntityId, validateThreadSettings } from '../../../ipc/ipc-validation'
import type { HarnessDriver } from '../../../drivers/driver.interface'
import type { PawnToolContext } from '../../../utilities/utility-orchestration-service'
import type {
  AgentPart,
  AgentSubagentActivity,
  AgentToolStatus,
  Thread,
  ThreadSettings,
  ThreadStatus
} from '../../../../lib/types'
import { messageId as createMessageId } from '../../../../lib/id'
import { rawErrorMessage } from '../chat-engine-errors'
import { ChatEngine, pawnModelOverride, pawnThinkingOverride } from '../../chat-engine'
import {
  type DelegationTarget,
  delegationFieldsFromInput,
  resolveDelegationTarget
} from '../../delegation/delegation-target'
import { awaitDelegationOutcome } from '../../delegation/delegation-report-grace'
import { pawnBatchAdvisory } from '../../delegation/pawn-admission'

/**
 * Where one pawn run happens, so a spawn and a user-requested retry settle the
 * same way: the card the spawner reads, the report it receives, and the thread
 * the run belongs to are all decided from this record.
 */
interface PawnRunRefs {
  projectId: string
  spawnerThreadId: string
  spawnerSessionId: string
  pawn: Thread
  settings: ThreadSettings
  driverId: string
  accountId?: string
  sessionId: string
  purpose: string
  instructions: string
  background: boolean
  startedAt: number
}

/**
 * What a run that produced no answer says.
 *
 * A pawn task is a deliverable, so a run that settled without one did not finish,
 * whatever the harness reported: the app may have closed mid-run, or the harness
 * may have ended its stream. Calling it finished is what made an interrupted pawn
 * read as done.
 */
const PAWN_UNFINISHED_MESSAGE =
  'The pawn agent stopped before it finished its task. The app closed during its run.'

/** What a followed pawn run came back with. */
interface PawnRunOutcome {
  ok: boolean
  message: string
}

/** The message a thrown value carries, for a report that has to be prose. */
function pawnErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Pawn agents: the worker threads an agent spawns for itself.
 *
 * A pawn is a real thread on a harness of its choosing that answers only to the
 * agent that spawned it. This unit owns its whole life   creating the thread
 * from a resolved target, steering it, following it to a real finish (including
 * through a provider retry), publishing its card into the spawner's trace, and
 * steering the finished report back.
 *
 * It owns nothing about Assignments, audits or transferred workers: those are
 * separate concerns in the composition root, which forwards the four pawn entry
 * points other units call.
 */
export class ChatEnginePawnAgents {
  constructor(private readonly host: ChatEngine) {}

  /** The pawn threads `spawnerThreadId` owns, whose runs this process holds. */
  async runningPawnThreads(projectId: string, spawnerThreadId: string): Promise<Thread[]> {
    const running: Thread[] = []
    for (const pawn of await this.pawnThreadsOf(projectId, spawnerThreadId)) {
      const ownerPid = await this.host.checkpointManager.activeTurnOwnerPid(projectId, pawn.id)
      if (ownerPid === process.pid) running.push(pawn)
    }
    return running
  }

  /** The pawn threads one thread spawned, whoever is running them. */
  async pawnThreadsOf(projectId: string, spawnerThreadId: string): Promise<Thread[]> {
    try {
      const threads = await this.host.threadManager.listThreads(projectId)
      return threads.filter((candidate) => isPawnWorkerThread(candidate, spawnerThreadId))
    } catch (error) {
      Logger.dev('Transferred-thread pawn lookup failed:', {
        projectId,
        spawnerThreadId,
        error: rawErrorMessage(error)
      })
      return []
    }
  }

  /**
   * Restart the pawn threads a release handed over.
   *
   * A pawn runs on a thread of its own, so a hand-off really does move it: the
   * departing instance stopped its run, and this instance continues the same
   * persisted session. Only the threads the release names are resumed, because a
   * pawn that had already finished must not be handed a fresh turn.
   */
  async resumeTransferredPawns(
    projectId: string,
    threadId: string,
    pawnThreadIds: readonly string[]
  ): Promise<void> {
    if (pawnThreadIds.length === 0) return
    for (const pawn of await this.pawnThreadsOf(projectId, threadId)) {
      if (!pawnThreadIds.includes(pawn.id)) continue
      try {
        await this.host.units['thread-lifecycle'].resumeThreadFromPersistedSession(pawn, {
          force: true,
          allowAgentOwnedThread: true
        })
      } catch (error) {
        // A pawn that will not resume must not fail the transfer: the primary is
        // already running here, and the pawn's thread is still open for the user.
        Logger.error('A transferred pawn agent could not be resumed:', {
          projectId,
          pawnThreadId: pawn.id,
          error: rawErrorMessage(error)
        })
      }
    }
  }

  /**
   * Run one engineering artifact tool for the turn that asked for it.
   *
   * Each artifact is created through the same machinery the Studio buttons use:
   * an isolated generation session that persists a reviewable draft and
   * broadcasts the matching `ready` event. Nothing is approved, implemented or
   * signed off on the user's behalf, so the existing review surface keeps owning
   * that decision. A request that cannot produce the artifact throws with a
   * plain reason the agent can relay or act on.
   */
  /**
   * Publish a pawn agent's activity onto the thread that spawned it.
   *
   * A pawn is a real thread, so its own transcript lives on that thread; the
   * spawning conversation gets the same card a nested sub-agent gets, carrying
   * the prompt the agent gave, the pawn's own session id (which its transcript
   * view loads) and, when it settles, its final report. The part is written to
   * the thread as a working-trace message and broadcast, so it survives a reopen
   * and updates live, exactly like a sub-agent part the harness streamed.
   */
  async publishPawnActivity(
    projectId: string,
    spawnerThreadId: string,
    spawnerSessionId: string,
    activity: AgentSubagentActivity
  ): Promise<void> {
    const part: Extract<AgentPart, { type: 'subagent' }> = {
      type: 'subagent',
      id: `pawn:${projectId}:${activity.childSessionId ?? spawnerThreadId}`,
      messageID: `pawn:${projectId}:${activity.childSessionId ?? spawnerThreadId}`,
      callID: `pawn:${projectId}:${activity.childSessionId ?? spawnerThreadId}`,
      activity
    }
    await this.host.threadManager
      .upsertMessages(projectId, spawnerThreadId, [
        {
          id: part.messageID,
          role: 'assistant',
          origin: 'subagent',
          visibility: 'working_trace',
          createdAt: activity.time?.start ?? Date.now(),
          ...(activity.time?.end === undefined ? {} : { completedAt: activity.time.end }),
          parts: [part]
        }
      ])
      .catch((error: unknown) =>
        Logger.info('Pawn activity could not be persisted', {
          spawnerThreadId,
          error: error instanceof Error ? error.message : String(error)
        })
      )
    if (this.host.sessionRegistry.get(spawnerSessionId)) {
      this.host.broadcast({ type: 'message.part.updated', sessionId: spawnerSessionId, part })
    }
  }

  /**
   * Spawn or continue a pawn agent: an independent worker thread owned by the
   * agent whose turn called the tool.
   *
   * The pawn is a real thread, not a nested session: it carries
   * `coordinatorThreadId` (which hides it from the thread list and keeps it out
   * of capacity accounting), `userInputLocked` (which refuses user-origin
   * prompts while internal turns still run), and the spawner's own permission
   * level, so a pawn can never do more than the agent that spawned it.
   *
   * Nothing here writes the user's pawn default: the configured selection is read
   * once per spawn and never replaced, so only the settings page can change it.
   */
  async runPawnTool(input: Record<string, unknown>, context: PawnToolContext): Promise<unknown> {
    const { projectId, threadId } = context
    const spawner = await this.host.threadManager.getThread(projectId, threadId)
    if (!spawner?.settings) {
      throw new Error('Select a model for this thread before spawning a pawn agent.')
    }
    if (spawner.userInputLocked === true || spawner.coordinatorThreadId) {
      throw new Error(
        'A pawn agent cannot spawn pawn agents. Report to the agent that spawned you instead.'
      )
    }
    const spawnerSettings = validateThreadSettings(spawner.settings)
    const rawInstructions = input['instructions']
    const instructions = typeof rawInstructions === 'string' ? rawInstructions.trim() : ''
    if (!instructions) {
      throw new Error('Describe the complete task for the pawn agent in `instructions`.')
    }
    const rawPurpose = input['purpose']
    const purpose = typeof rawPurpose === 'string' ? rawPurpose.trim() : ''
    const rawPawnId = input['pawn_id']
    const pawnId = typeof rawPawnId === 'string' ? rawPawnId.trim() : ''
    const background = input['background'] === true

    const spawned = pawnId
      ? null
      : await this.spawnPawnThread(
          projectId,
          spawner,
          spawnerSettings,
          input,
          purpose,
          instructions
        )
    const pawn = spawned ? spawned.pawn : await this.requirePawnThread(projectId, threadId, pawnId)
    // A spawn past the recommended batch of four still starts. The advisory rides
    // along in every result of this call, including the ones that report hours
    // later, so the agent batches the next spawn instead of guessing.
    const batch = spawned?.recommendation ? { recommendation: spawned.recommendation } : {}
    const settings = pawn.settings
    if (!settings) throw new Error('The pawn agent has no model settings.')

    const driverId = settings.harnessId || DEFAULT_HARNESS
    const { projectPath } = await this.host.resolve(
      projectId,
      driverId,
      pawn.id,
      settings.accountId
    )
    const sessionId = await this.host.ensureSession(projectId, pawn.id, driverId)
    const run: PawnRunRefs = {
      projectId,
      spawnerThreadId: threadId,
      spawnerSessionId: context.sessionId,
      pawn,
      settings,
      driverId,
      accountId: settings.accountId,
      sessionId,
      purpose,
      instructions,
      background,
      startedAt: Date.now()
    }
    await this.registerPawnSession(run, projectPath)
    await this.publishPawnRun(run, 'running')
    const prompt = this.pawnRunPrompt(run, spawner.settings, false)

    const messageId = createMessageId()
    // Steering: an instruction for a pawn that is still working goes into the
    // work in progress, because a harness takes a prompt sent to a live session
    // into its running turn instead of refusing it. That is how a user who
    // dislikes the direction reaches a pawn: they tell the agent that spawned it,
    // and that agent calls this tool again with the same `pawn_id`.
    //
    // A steer must not arm a second completion waiter. There is exactly one per
    // session, so replacing the one the spawn armed would strand it until its
    // timer fired and then report a failure that never happened.
    const pawnIsWorking =
      this.host.state.childSessionActivityStatuses.get(sessionId) === 'running' ||
      this.host.sessionStatuses.get(sessionId)?.state === 'working'
    const steer = pawnId !== '' && pawnIsWorking
    if (steer) {
      await this.host.sendPrompt(
        projectId,
        pawn.id,
        settings,
        prompt,
        [],
        undefined,
        messageId,
        undefined,
        undefined,
        undefined,
        'internal',
        {
          action: `Update from the agent that spawned you · ${pawn.title}`.slice(0, 120),
          body: instructions.slice(0, 20_000)
        }
      )
      return {
        pawnId: pawn.id,
        threadId: pawn.id,
        title: pawn.title,
        status: 'running',
        steered: true,
        model: { providerId: settings.providerId, modelId: settings.modelId },
        thinkingLevel: settings.thinkingLevel,
        note: 'The update reached the pawn while it works, so it applies to the work in progress. Its report will steer you when it finishes; do not end your turn with nothing to do while it runs.'
      }
    }
    const completion = this.host.units['turns-sessions'].waitForSessionCompletion(
      sessionId,
      ChatEngine.PAWN_RUN_TIMEOUT_MS,
      'Pawn agent'
    )
    try {
      // The first run goes through the app's own send path, exactly like a
      // retry: that path opens the turn's checkpoint (the snapshot the changes
      // card and diff panel read), persists the pawn's prompt on its thread and
      // broadcasts the turn. Sending straight to the driver skipped all of it,
      // so a pawn's main run had no checkpoint to diff and its prompt was
      // never a user message the transcript could align to.
      await this.host.sendPrompt(
        projectId,
        pawn.id,
        settings,
        prompt,
        [],
        undefined,
        messageId,
        undefined,
        undefined,
        undefined,
        'internal',
        {
          action: `Pawn agent · ${pawn.title}`.slice(0, 120),
          body: instructions.slice(0, 20_000)
        }
      )
    } catch (error) {
      // The turn never started, so nothing will ever resolve this waiter. Keep
      // its rejection handled and let the original failure reach the agent.
      void completion.catch(() => undefined)
      throw error
    }

    /**
     * Follow the pawn until it has really finished, and report then.
     *
     * The waiter is not trusted once. A harness can close a turn "successfully"
     * around the provider error that really stopped it, and a provider failure
     * settles a turn while the app parks the thread on `working-paused` and
     * retries it. So the pawn's own record decides, and a run that is not over
     * yet is followed instead of being reported as done.
     */
    if (!background) {
      const verdict = await Promise.race([
        completion.then(
          () => 'completed' as const,
          (error: unknown) => pawnErrorMessage(error)
        ),
        new Promise<'running'>((resolve) => {
          const timer = setTimeout(() => resolve('running'), ChatEngine.PAWN_FOREGROUND_WAIT_MS)
          // Never let the budget timer hold the process open on its own.
          timer.unref?.()
        })
      ])
      const failure =
        verdict === 'running'
          ? null
          : verdict === 'completed'
            ? await this.pawnRunFailure(run)
            : verdict
      if (verdict === 'completed' && failure === null) {
        const report = await this.finishPawnRun(run, { ok: true, message: '' })
        return {
          pawnId: pawn.id,
          threadId: pawn.id,
          title: pawn.title,
          status: 'completed',
          model: { providerId: settings.providerId, modelId: settings.modelId },
          thinkingLevel: settings.thinkingLevel,
          output: report,
          ...batch
        }
      }
      if (verdict !== 'running') {
        // The retry policy may already own this thread, so the same grace applies
        // to a call that was waiting inline: report the failure only once the run
        // is still failed a minute later, and follow the retry when one started.
        const settlement = await awaitDelegationOutcome(
          'failed',
          () => this.pawnThreadStatus(projectId, pawn.id),
          { retryAt: () => this.pawnRetryAt(sessionId) }
        )
        if (!settlement.report) {
          this.followPawnRun(
            run,
            this.host.units['turns-sessions'].waitForSessionCompletion(
              sessionId,
              ChatEngine.PAWN_RUN_TIMEOUT_MS,
              'Pawn agent'
            )
          )
          return {
            pawnId: pawn.id,
            threadId: pawn.id,
            title: pawn.title,
            status: 'running',
            model: { providerId: settings.providerId, modelId: settings.modelId },
            thinkingLevel: settings.thinkingLevel,
            note: 'The pawn hit a provider error and the app is retrying it, so this is not a failure yet. Its report will steer you when the retry settles; do not re-spawn it.',
            ...batch
          }
        }
        if (settlement.status === 'completed') {
          const report = await this.finishPawnRun(run, { ok: true, message: '' })
          return {
            pawnId: pawn.id,
            threadId: pawn.id,
            title: pawn.title,
            status: 'completed',
            model: { providerId: settings.providerId, modelId: settings.modelId },
            thinkingLevel: settings.thinkingLevel,
            output: report,
            ...batch
          }
        }
        const reason = failure ?? 'The pawn agent session failed.'
        this.host.state.childSessionActivityStatuses.set(sessionId, 'error')
        await this.publishPawnRun(run, 'error', { error: reason })
        throw new Error(`Pawn agent failed: ${reason}`)
      }
    }

    // Background, or a foreground call that outlived its inline budget: report
    // once, when the pawn's thread has actually finished.
    this.followPawnRun(run, completion)
    return {
      pawnId: pawn.id,
      threadId: pawn.id,
      title: pawn.title,
      status: 'running',
      model: { providerId: settings.providerId, modelId: settings.modelId },
      thinkingLevel: settings.thinkingLevel,
      note: 'The pawn is still working. Its final report will steer you when it finishes; continue with other work and do not end the turn with nothing to do while it runs.',
      ...batch
    }
  }

  /**
   * Run a pawn again from the thread itself, on the model the thread carries now.
   *
   * A pawn answers only to the agent that spawned it, so nothing it does is
   * reachable by typing into it. That must not leave a failed pawn unrecoverable:
   * a rate limit, a paused provider or a task spawned on the wrong model or
   * thinking level is exactly what the person watching the pawn has to fix, and
   * they fix it here without a conversation. The run is internal, so the pawn's
   * lock still refuses user prompts; its report still steers the spawner.
   *
   * `picked` is the model the reader chose in the card beside the retry. The
   * picker saves the thread asynchronously, so a retry that read the row back
   * could race that write and run the model the reader just moved away from. The
   * pick is persisted here, before the run starts, and the run uses it.
   */
  async retryPawnRun(projectId: string, threadId: string, picked?: ThreadSettings): Promise<void> {
    this.host.units['messages'].touchUserActivity()
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Pawn thread ID')
    const pawn = await this.host.threadManager.getThread(projectId, threadId)
    if (!pawn || pawn.coordinatorThreadId === undefined || pawn.auditorThreadId !== undefined) {
      throw new Error('That thread is not a pawn agent, so it has no run to retry.')
    }
    if (!pawn.settings) throw new Error('The pawn agent has no model settings.')
    if (pawn.status === 'completed' || pawn.lastOutcome === 'completed') {
      throw new Error('That pawn agent already finished its run. There is nothing to retry.')
    }
    const settings = validateThreadSettings(picked ?? pawn.settings)
    if (picked) await this.host.threadManager.updateSettings(projectId, pawn.id, settings)
    const spawner = await this.host.threadManager
      .getThread(projectId, pawn.coordinatorThreadId)
      .catch(() => null)
    const driverId = settings.harnessId || DEFAULT_HARNESS
    const { projectPath } = await this.host.resolve(
      projectId,
      driverId,
      pawn.id,
      settings.accountId
    )
    const sessionId = await this.host.ensureSession(projectId, pawn.id, driverId)
    if (this.host.sessionStatuses.get(sessionId)?.state === 'working') {
      throw new Error('The pawn agent is still working. Stop it before retrying its run.')
    }
    const existing = pawn.sessionId === sessionId
    // The user is running this now, on the model the thread carries now: the
    // queued resume the retry policy parked belongs to the old turn.
    this.host.state.retryScheduler?.clear(sessionId)
    this.host.state.retryScheduler?.clearRateLimitCooldown(pawn.id)
    this.host.state.userAbortedSessions.delete(sessionId)
    this.host.handledIdleSessions.delete(sessionId)
    await this.host.threadManager.clearStoppedByUser(projectId, pawn.id)
    const task = existing ? await this.pawnRecordedTask(projectId, pawn, sessionId) : null
    const run: PawnRunRefs = {
      projectId,
      spawnerThreadId: pawn.coordinatorThreadId,
      spawnerSessionId: spawner?.sessionId ?? '',
      pawn,
      settings,
      driverId,
      accountId: settings.accountId,
      sessionId,
      purpose: task?.purpose ?? '',
      instructions: task?.instructions ?? '',
      background: false,
      startedAt: Date.now()
    }
    await this.registerPawnSession(run, projectPath)
    await this.publishPawnRun(run, 'running')
    const completion = this.host.units['turns-sessions'].waitForSessionCompletion(
      sessionId,
      ChatEngine.PAWN_RUN_TIMEOUT_MS,
      'Pawn agent'
    )
    const text = task
      ? this.pawnRunPrompt(run, spawner?.settings, true)
      : [
          'Retry the task you were given. Its earlier attempt stopped before it finished, so continue from the work already in this session and complete it.',
          PAWN_AGENT_CONTRACT
        ].join('\n\n')
    try {
      await this.host.sendPrompt(
        projectId,
        pawn.id,
        settings,
        text,
        [],
        undefined,
        createMessageId(),
        undefined,
        undefined,
        undefined,
        'internal',
        {
          action: 'Retry pawn run',
          body: (task?.instructions ?? text).slice(0, 20_000)
        }
      )
    } catch (error) {
      // The turn never started, so nothing will ever resolve this waiter.
      void completion.catch(() => undefined)
      this.host.state.childSessionActivityStatuses.set(sessionId, 'error')
      await this.publishPawnRun(run, 'error', { error: pawnErrorMessage(error) })
      throw error
    }
    this.followPawnRun(run, completion)
  }

  /**
   * The instruction a pawn was spawned with, read back from the card its spawner
   * keeps. A retry re-runs the same task instead of inventing a new one, and the
   * prompt is rebuilt rather than replayed so it still describes the model the
   * pawn runs on now.
   */
  async pawnRecordedTask(
    projectId: string,
    pawn: Thread,
    sessionId: string
  ): Promise<{ purpose: string; instructions: string } | null> {
    if (!pawn.coordinatorThreadId) return null
    const messages = await this.host.threadManager
      .loadMessages(projectId, pawn.coordinatorThreadId)
      .catch(() => [])
    for (const message of [...messages].reverse()) {
      for (const part of message.parts) {
        if (part.type !== 'subagent') continue
        const activity = part.activity
        if (activity.pawn !== true || activity.childSessionId !== sessionId) continue
        const instructions = activity.prompt?.trim()
        if (!instructions) continue
        return { purpose: activity.description?.trim() ?? '', instructions }
      }
    }
    return null
  }

  /** The prompt a pawn receives, identical for its first run and a user retry. */
  pawnRunPrompt(
    run: PawnRunRefs,
    spawnerSettings: ThreadSettings | undefined,
    isRetry: boolean
  ): string {
    const { settings, purpose, instructions, spawnerThreadId } = run
    return [
      `You are a CodeInOven pawn agent: an independent worker thread spawned by the agent working on thread ${spawnerThreadId}, and you answer to that agent alone.`,
      purpose ? `Purpose: ${purpose}.` : '',
      `You run on ${settings.harnessId}${settings.ovenId === spawnerSettings?.ovenId ? '' : ` on the Oven ${settings.ovenId}`}, which may be a different harness from the agent that spawned you. Nothing about your instructions changes because of that: work in this checkout, use this harness's own tools, and report back the same way.`,
      'The user cannot prompt you and does not answer you. Work autonomously, do not ask the user questions, and do not commit: the agent that spawned you validates your work and commits it. Your report lists every path you changed as uncommitted, because that list is the only thing its commit can rely on.',
      isUnrestrictedLevel(settings.permissionLevel)
        ? 'You have full access to this project.'
        : 'Destructive actions need approval, which is surfaced on the thread that spawned you.',
      PAWN_AGENT_CONTRACT,
      isRetry
        ? 'This is a retry of this task. An earlier attempt stopped before it finished, so continue from the work already in this session and complete the task.'
        : '',
      '',
      'Instruction from the agent that spawned you:',
      '',
      instructions
    ]
      .filter(Boolean)
      .join('\n')
  }

  /**
   * A pawn's session belongs to the pawn's own thread. Registering the owner is
   * what lets the spawning conversation's card and the pawn's own board open the
   * transcript while the run continues.
   */
  private async registerPawnSession(run: PawnRunRefs, projectPath: string): Promise<void> {
    this.host.state.childSessionOwners.set(run.sessionId, {
      projectId: run.projectId,
      threadId: run.pawn.id,
      projectPath,
      driverId: run.driverId,
      accountId: run.accountId
    })
    this.host.state.childSessionActivityStatuses.set(run.sessionId, 'running')
  }

  /** The activity record a pawn's card shows for one lifecycle state. */
  private pawnRunActivity(
    run: PawnRunRefs,
    status: AgentToolStatus,
    patch: Partial<AgentSubagentActivity> = {}
  ): AgentSubagentActivity {
    return {
      status,
      agent: run.purpose || 'Pawn agent',
      description: run.purpose,
      prompt: run.instructions,
      childSessionId: run.sessionId,
      providerId: run.settings.providerId,
      modelId: run.settings.modelId,
      thinkingLevel: run.settings.thinkingLevel,
      background: run.background,
      pawn: true,
      time: { start: run.startedAt, ...(status === 'running' ? {} : { end: Date.now() }) },
      ...patch
    }
  }

  /** Publish one state of a pawn run onto the thread that spawned it. */
  private async publishPawnRun(
    run: PawnRunRefs,
    status: AgentToolStatus,
    patch: Partial<AgentSubagentActivity> = {}
  ): Promise<void> {
    await this.publishPawnActivity(
      run.projectId,
      run.spawnerThreadId,
      run.spawnerSessionId,
      this.pawnRunActivity(run, status, patch)
    )
  }

  /**
   * The failure the pawn's own record carries, when its run did not really finish.
   *
   * A completion waiter answers "the turn settled", not "the work succeeded". A
   * harness can close a turn around the rate limit that stopped it, and a turn can
   * settle while the app has already queued its retry. Reading the pawn's own row,
   * its session status and its transcript is what stops a failed pawn being
   * presented as done.
   */
  private async pawnRunFailure(run: PawnRunRefs): Promise<string | null> {
    const thread = await this.host.threadManager
      .getThread(run.projectId, run.pawn.id)
      .catch(() => null)
    // A finished run is finished. Whatever an old session status or an older
    // transcript still remembers about a failure belongs to an attempt that was
    // already retried, and offering to run this again would ask the reader to
    // redo work that landed.
    if (thread !== null && (thread.status === 'completed' || thread.lastOutcome === 'completed')) {
      return null
    }
    const recorded = thread?.lastError?.trim()
    if (thread !== null && thread.status === 'failed') {
      return recorded || 'The pawn agent run failed.'
    }
    if (thread !== null && thread.lastOutcome === 'failed' && recorded) return recorded
    return this.pawnRecordedProviderError(run)
  }

  /**
   * The provider error this run actually recorded, or null when the harness never
   * reported one. A run the user stopped records none, so it is never rewritten
   * as a failure.
   */
  private async pawnRecordedProviderError(run: PawnRunRefs): Promise<string | null> {
    const status = this.host.sessionStatuses.get(run.sessionId)
    if (status?.state === 'error') {
      return status.issue?.message?.trim() || 'The pawn agent run failed.'
    }
    try {
      const { driver, projectPath } = await this.host.resolve(
        run.projectId,
        run.driverId,
        run.pawn.id,
        run.accountId
      )
      const messages = await driver.loadMessages(projectPath, run.sessionId)
      // Only the newest assistant answer speaks for the run: scanning for any
      // error ever recorded kept a long-fixed failure on screen after a later
      // attempt succeeded.
      const last = [...messages].reverse().find((message) => message.role === 'assistant')
      return last?.error?.trim() || null
    } catch {
      return null
    }
  }

  /**
   * Record a real provider failure on the pawn's own row.
   *
   * The spawner's card is not the only place the failure has to land: the pawn's
   * row is what its board groups by and what the person opens to fix it, and a
   * row left as `interrupted` tells them nothing about the rate limit that stopped
   * the run. A stop with no provider error is left exactly as it is.
   */
  private async markPawnThreadFailed(run: PawnRunRefs, reason?: string): Promise<void> {
    const failure = (await this.pawnRecordedProviderError(run)) ?? reason?.trim() ?? ''
    if (!failure) return
    const thread = await this.host.threadManager
      .getThread(run.projectId, run.pawn.id)
      .catch(() => null)
    if (!thread || thread.status === 'failed') return
    await this.host.threadManager
      .setStatus(run.projectId, run.pawn.id, 'failed', {
        error: failure,
        notify: false,
        touchActivity: false
      })
      .catch((error: unknown) =>
        Logger.info('A failed pawn run could not be recorded on its thread', {
          threadId: run.pawn.id,
          error: pawnErrorMessage(error)
        })
      )
  }

  /**
   * Settle a pawn run the app died in the middle of.
   *
   * A crash kills the follow that would have published the pawn's outcome, so its
   * card stays `running` with no end time and its row keeps whatever it had    a
   * task the board shows as done while nothing about it finished. This reads what
   * the run itself recorded and writes that truth back, once, for the pawns of one
   * spawner or for a single pawn.
   */
  async repairStrandedPawnRuns(
    projectId: string,
    spawnerThreadId: string,
    onlyPawnId?: string
  ): Promise<void> {
    const cards = await this.pawnCardsOf(projectId, spawnerThreadId)
    if (cards.size === 0) return
    for (const pawn of await this.pawnThreadsOf(projectId, spawnerThreadId)) {
      if (onlyPawnId !== undefined && pawn.id !== onlyPawnId) continue
      const sessionId = pawn.sessionId
      if (!sessionId) continue
      const card = cards.get(sessionId)
      if (!card) continue
      const claimedDone = card.status === 'completed'
      if (!claimedDone && card.status !== 'running' && card.status !== 'pending') continue
      // A turn live in this process is the run itself: never settle over it.
      if (this.host.sessionStatuses.get(sessionId)?.state === 'working') continue
      const ownerPid = await this.host.checkpointManager
        .activeTurnOwnerPid(projectId, pawn.id)
        .catch(() => null)
      if (ownerPid !== null) continue
      const messages = await this.host.threadManager
        .loadSubagentMessages(projectId, pawn.id, sessionId)
        .catch(() => [])
      const last = [...messages].reverse().find((message) => message.role === 'assistant')
      const finalText = last
        ? last.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
            .trim()
        : ''
      // A card that already names a finish with an answer behind it is truthful.
      if (claimedDone && finalText.length > 0) continue
      const activity: AgentSubagentActivity = {
        ...card,
        time: { start: card.time?.start ?? pawn.createdAt, end: last?.completedAt ?? Date.now() }
      }
      const settings = pawn.settings ? validateThreadSettings(pawn.settings) : null
      const run: PawnRunRefs | null = settings
        ? {
            projectId,
            spawnerThreadId,
            spawnerSessionId: '',
            pawn,
            settings,
            driverId: settings.harnessId || DEFAULT_HARNESS,
            accountId: settings.accountId,
            sessionId,
            purpose: card.description ?? '',
            instructions: card.prompt ?? '',
            background: false,
            startedAt: card.time?.start ?? pawn.createdAt
          }
        : null
      const providerError = last?.error?.trim()
      if (providerError) {
        this.host.state.childSessionActivityStatuses.set(sessionId, 'error')
        await this.publishPawnActivity(projectId, spawnerThreadId, '', {
          ...activity,
          status: 'error',
          error: `The pawn agent failed: ${providerError}`
        })
        if (run) await this.markPawnThreadFailed(run, `The pawn agent failed: ${providerError}`)
        continue
      }
      if (finalText.length > 0) {
        this.host.state.childSessionActivityStatuses.set(sessionId, 'completed')
        await this.publishPawnActivity(projectId, spawnerThreadId, '', {
          ...activity,
          status: 'completed',
          output: finalText
        })
        continue
      }
      // No provider error and no answer: the run never delivered its task, which
      // is a failure the spawner has to answer for, not a finished one.
      this.host.state.childSessionActivityStatuses.set(sessionId, 'error')
      await this.publishPawnActivity(projectId, spawnerThreadId, '', {
        ...activity,
        status: 'error',
        error: PAWN_UNFINISHED_MESSAGE
      })
      if (run) await this.markPawnThreadFailed(run, PAWN_UNFINISHED_MESSAGE)
    }
  }

  /** The pawn cards a spawner holds, keyed by the child session they describe. */
  private async pawnCardsOf(
    projectId: string,
    spawnerThreadId: string
  ): Promise<Map<string, AgentSubagentActivity>> {
    const cards = new Map<string, AgentSubagentActivity>()
    const records = await this.host.threadManager
      .loadMessageRecords(projectId, spawnerThreadId)
      .catch(() => [])
    for (const message of records) {
      for (const part of message.parts) {
        if (part.type !== 'subagent' || part.activity.pawn !== true) continue
        const sessionId = part.activity.childSessionId
        if (sessionId) cards.set(sessionId, part.activity)
      }
    }
    return cards
  }

  /**
   * What the open pawn thread needs to show: whether its run is live, and the
   * failure it ended on when it is not.
   *
   * A pawn takes no user prompt, so the card that replaces its composer is the
   * only place its failure can be read and acted on. The failure is read from the
   * records the run itself left (row, session, transcript) rather than guessed
   * from a live event the panel may have missed.
   */
  async pawnRunState(
    projectId: string,
    threadId: string
  ): Promise<{ pawn: boolean; running: boolean; failure: string | null }> {
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Pawn thread ID')
    const opening = await this.host.threadManager.getThread(projectId, threadId).catch(() => null)
    if (
      !opening ||
      opening.coordinatorThreadId === undefined ||
      opening.auditorThreadId !== undefined
    ) {
      return { pawn: false, running: false, failure: null }
    }
    // A run the app died inside left its card claiming it still works. Settle it
    // from its own transcript before answering, so the view reports the failure
    // that actually happened instead of a run that never ends.
    await this.repairStrandedPawnRuns(projectId, opening.coordinatorThreadId, opening.id)
    const pawn =
      (await this.host.threadManager.getThread(projectId, threadId).catch(() => null)) ?? opening
    const running =
      this.host.sessionStatuses.get(pawn.sessionId ?? '')?.state === 'working' ||
      pawn.status === 'executing' ||
      pawn.status === 'planning'
    const failure = running
      ? null
      : pawn.status === 'completed' || pawn.lastOutcome === 'completed'
        ? null
        : pawn.settings
          ? await this.pawnRunFailure({
              projectId,
              spawnerThreadId: opening.coordinatorThreadId,
              spawnerSessionId: '',
              pawn,
              settings: validateThreadSettings(pawn.settings),
              driverId: pawn.settings.harnessId || DEFAULT_HARNESS,
              accountId: pawn.settings.accountId,
              sessionId: pawn.sessionId ?? '',
              purpose: '',
              instructions: '',
              background: false,
              startedAt: pawn.createdAt
            })
          : (pawn.lastError?.trim() ?? null)
    return { pawn: true, running, failure }
  }

  /**
   * Follow a pawn until it has really finished, and report then.
   *
   * Used by a background spawn, a foreground spawn that outlived its inline
   * budget, and a user retry. The waiter is not trusted once: the pawn's own
   * thread says whether the run is over, and a run parked on a queued resume is
   * followed rather than reported as finished.
   */
  private followPawnRun(run: PawnRunRefs, waiter: Promise<unknown>): void {
    void waiter
      .then(
        (): PawnRunOutcome => ({ ok: true, message: '' }),
        (error: unknown): PawnRunOutcome => ({
          ok: false,
          message: `The pawn agent failed: ${pawnErrorMessage(error)}`
        })
      )
      .then(async (result) => {
        const failure = await this.pawnRunFailure(run)
        const retryQueued = this.pawnRetryAt(run.sessionId) !== undefined
        if (result.ok && failure === null && !retryQueued) {
          await this.finishPawnRun(run, { ok: true, message: '' })
          return
        }
        const outcome: PawnRunOutcome =
          failure === null
            ? this.host.state.userAbortedSessions.has(run.sessionId) && !result.ok
              ? { ok: false, message: 'The pawn agent was stopped before it finished.' }
              : result
            : { ok: false, message: `The pawn agent failed: ${failure}` }
        const settlement = await awaitDelegationOutcome(
          'failed',
          () => this.pawnThreadStatus(run.projectId, run.pawn.id),
          { retryAt: () => this.pawnRetryAt(run.sessionId) }
        )
        if (!settlement.report) {
          // A retry owns the run: it is working again, or its resume is queued
          // and has not started yet. Keep the card live and follow that turn,
          // because the retry's own finish is the report. A waiter already armed
          // belongs to whoever started the current turn, so following it here
          // too would replace it with a second watcher that reports twice.
          this.host.state.childSessionActivityStatuses.set(run.sessionId, 'running')
          await this.publishPawnRun(run, 'running')
          if (this.host.state.completionWaiters.has(run.sessionId)) return
          this.followPawnRun(
            run,
            this.host.units['turns-sessions'].waitForSessionCompletion(
              run.sessionId,
              ChatEngine.PAWN_RUN_TIMEOUT_MS,
              'Pawn agent'
            )
          )
          return
        }
        await this.finishPawnRun(
          run,
          settlement.status === 'completed' ? { ok: true, message: '' } : outcome
        )
      })
      .catch((error: unknown) =>
        Logger.info('Pawn agent report could not reach its spawner', {
          threadId: run.pawn.id,
          spawnerThreadId: run.spawnerThreadId,
          error: pawnErrorMessage(error)
        })
      )
  }

  /**
   * Publish a pawn's settled card and hand its report to the spawner's queue.
   *
   * Returns the report so a foreground caller can answer its tool call with the
   * same text the spawner is about to read.
   */
  private async finishPawnRun(run: PawnRunRefs, outcome: PawnRunOutcome): Promise<string> {
    const { driver, projectPath } = await this.host.resolve(
      run.projectId,
      run.driverId,
      run.pawn.id,
      run.accountId
    )
    const aborted = this.host.state.userAbortedSessions.has(run.sessionId)
    // A turn that settled without an answer never delivered its task: a crash, a
    // harness that closed, a process that went away. Reporting that as completed
    // is what made unfinished pawns read as done.
    let settled = outcome
    if (outcome.ok) {
      const finalText = (await this.pawnFinalMessage(driver, projectPath, run.sessionId)).trim()
      settled =
        finalText.length > 0
          ? { ok: true, message: finalText }
          : {
              ok: false,
              message: aborted
                ? 'The pawn agent was stopped before it finished its task.'
                : PAWN_UNFINISHED_MESSAGE
            }
    }
    const report = settled.message || 'The pawn agent returned no message.'
    this.host.state.childSessionActivityStatuses.set(
      run.sessionId,
      settled.ok ? 'completed' : aborted ? 'aborted' : 'error'
    )
    if (!settled.ok && !aborted) await this.markPawnThreadFailed(run, settled.message)
    await this.publishPawnRun(
      run,
      settled.ok ? 'completed' : aborted ? 'aborted' : 'error',
      settled.ok ? { output: report } : { error: report }
    )
    await this.reportPawnCompletion(run.projectId, run.pawn, run.purpose, report, {
      spawnerThreadId: run.spawnerThreadId,
      retryAt: this.pawnRetryAt(run.sessionId)
    })
    return report
  }

  /**
   * Create the pawn's thread.
   *
   * The target is resolved exactly as a dispatch resolves one: nothing named
   * inherits the spawner's harness, account, model and Oven, and anything named
   * is validated against the real catalogs before a thread exists. A pawn is
   * therefore not tied to the harness that spawned it   `harnessId`, `accountId`
   * and `ovenId` decide where it runs, and the thread is created there.
   *
   * Hidden (owned by the spawner) and locked against user input, with the
   * thinking level at the lowest one unless this call named another.
   */
  async spawnPawnThread(
    projectId: string,
    spawner: Thread,
    spawnerSettings: ThreadSettings,
    input: Record<string, unknown>,
    purpose: string,
    instructions: string
  ): Promise<{ pawn: Thread; recommendation: string | null }> {
    const target = await this.resolvePawnTarget(projectId, spawnerSettings, input)
    const settings: ThreadSettings = {
      ...target.settings,
      // A pawn owns one task, so the Engineering planning modes and any audit
      // loop never follow it in: they belong to the thread the user is watching.
      assignmentMode: false,
      loopMode: false,
      loopAuditor: undefined,
      reportToCoordinator: undefined
    }
    // The batch size is a recommendation, so this never blocks the spawn: a plan
    // larger than four starts its first four, reads their reports, then starts the
    // next four. The rate limit that stopped eleven pawns in six seconds belongs
    // to the account, so the agent is told when it goes past the batch.
    const recommendation = await this.pawnBatchRecommendation(settings)
    const names = await this.host.storage.getWorkerNames()
    const name = names[randomInt(names.length)] ?? 'agent'
    const label = purpose || instructions.split('\n')[0].slice(0, 60)
    const pawn = await this.host.threadManager.createThread({
      projectId,
      providerId: settings.providerId,
      title: `pawn-${name}: ${label}`.slice(0, 120),
      titleSource: 'manual',
      settings,
      featureSlug: spawner.featureSlug,
      scopeBucketId: spawner.scopeBucketId,
      // A working directory belongs to the machine that holds it. A pawn moved to
      // another Oven checks that machine's own checkout, so the spawner's local
      // path would point at a tree the pawn cannot see.
      ...(settings.ovenId === spawner.settings?.ovenId && spawner.workingDirectory
        ? { workingDirectory: spawner.workingDirectory }
        : {}),
      coordinatorThreadId: spawner.id,
      userInputLocked: true
    })
    return { pawn, recommendation }
  }

  /**
   * What to tell the agent when this spawn goes past the recommended batch.
   *
   * The count is read from the threads the app already tracks: a pawn carries its
   * coordinator, and a busy status means its turn is in flight. A read that fails
   * never adds a note, because a broken count must not change what the agent
   * hears; only a real count past the recommendation does. Nothing is refused.
   */
  async pawnBatchRecommendation(settings: ThreadSettings): Promise<string | null> {
    const result = await this.host.database
      .queryViaWorker(
        `SELECT COUNT(*) AS running FROM threads
          WHERE coordinator_thread_id IS NOT NULL
            AND assignment_id IS NULL
            AND status IN ('planning', 'executing', 'working-paused')
            AND session_harness_id = ?
            AND COALESCE(session_account_id, '') = ?`,
        [settings.harnessId, settings.accountId ?? ''],
        1
      )
      .catch(() => null)
    if (!result?.ok) return null
    const row = (result.rows ?? [])[0] as { running?: number | string } | undefined
    const running = Number(row?.running ?? 0)
    return pawnBatchAdvisory({
      running: Number.isFinite(running) ? running : 0,
      harnessId: settings.harnessId,
      ...(settings.accountId ? { accountId: settings.accountId } : {})
    })
  }

  /**
   * Read where a pawn should run.
   *
   * The same resolver a dispatch uses, with the two pawn policies layered on: it
   * thinks at the lowest level unless told otherwise, and it starts at the app
   * default permission tier rather than inheriting full access from a
   * conversation nobody is watching.
   */
  async resolvePawnTarget(
    projectId: string,
    spawnerSettings: ThreadSettings,
    input: Record<string, unknown>
  ): Promise<DelegationTarget> {
    const deps = this.host.orchestration?.delegationDeps
    if (!deps) {
      throw new Error('Delegating work is not available on this thread yet. Try again.')
    }
    // `model` is the compact form the tool has always accepted. A model is only
    // "named" when this call named one: filling the rest in from the spawner
    // would turn every inheritance into a validated model switch.
    const compactModel = pawnModelOverride(input['model'])
    const explicit = delegationFieldsFromInput(input)
    const namedProviderId =
      explicit.providerId ??
      (compactModel && 'providerId' in compactModel ? compactModel.providerId : undefined)
    const namedModelId = explicit.modelId ?? compactModel?.modelId
    const namesModel = Boolean(explicit.harnessId || namedProviderId || namedModelId)
    // A provider and model named without a harness run on this thread's harness,
    // which is what the compact `provider/model` form has always meant. A harness
    // named on its own is passed through alone so the resolver refuses it with
    // the rule the agent has to follow.
    const namedHarnessId =
      explicit.harnessId ??
      (namedProviderId && namedModelId ? spawnerSettings.harnessId : undefined)
    const thinkingLevel = pawnThinkingOverride(input['thinking_level'])
    return resolveDelegationTarget(deps, {
      projectId,
      base: spawnerSettings,
      ...(namesModel && namedHarnessId ? { harnessId: namedHarnessId } : {}),
      ...(namedProviderId ? { providerId: namedProviderId } : {}),
      ...(namedModelId ? { modelId: namedModelId } : {}),
      ...(explicit.accountId ? { accountId: explicit.accountId } : {}),
      ...(explicit.ovenId ? { ovenId: explicit.ovenId } : {}),
      ...(explicit.ovenPath ? { ovenPath: explicit.ovenPath } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      thinkingFloor: PAWN_DEFAULT_THINKING_LEVEL,
      ...(explicit.permissionLevel ? { permissionLevel: explicit.permissionLevel } : {}),
      permissionFallback: PAWN_DEFAULT_PERMISSION_LEVEL
    })
  }

  /**
   * Resolve a pawn the caller already spawned. Ownership is enforced here and
   * nowhere else: a thread is a pawn of this turn only when it is locked and
   * points back at the calling thread, so one agent can never continue another's
   * pawn.
   */
  async requirePawnThread(
    projectId: string,
    spawnerThreadId: string,
    pawnId: string
  ): Promise<Thread> {
    const pawn = await this.host.threadManager.getThread(projectId, pawnId)
    if (
      !pawn ||
      pawn.coordinatorThreadId !== spawnerThreadId ||
      pawn.userInputLocked !== true ||
      pawn.auditorThreadId !== undefined
    ) {
      throw new Error(
        'That id is not a pawn agent this thread spawned. Spawn one by calling this tool without `pawn_id`.'
      )
    }
    return pawn
  }

  /** The pawn's own final message: the last assistant text on its thread. */
  async pawnFinalMessage(
    driver: HarnessDriver,
    projectPath: string,
    sessionId: string
  ): Promise<string> {
    const messages = await driver.loadMessages(projectPath, sessionId)
    const response = [...messages].reverse().find((message) => message.role === 'assistant')
    if (!response) return ''
    return response.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
      .trim()
  }

  /**
   * The pawn thread's status now, or null when the row is gone.
   *
   * Read after the grace window rather than remembered from the settle that
   * scheduled the check, because the app's retry policy may have parked and then
   * resumed the thread in the meantime.
   */
  async pawnThreadStatus(projectId: string, pawnId: string): Promise<ThreadStatus | null> {
    const thread = await this.host.threadManager.getThread(projectId, pawnId).catch(() => null)
    return thread?.status ?? null
  }

  /** When the app will resume this pawn's session, if a retry is queued. */
  pawnRetryAt(sessionId: string): number | undefined {
    const record = this.host.state.retryScheduler?.getPendingRetry(sessionId)
    if (!record) return undefined
    return record.retryAt ?? record.resetAt
  }

  /**
   * Hand a finished pawn's report to the queue that delivers it to the spawner.
   *
   * A pawn's whole point is that its work lands in the spawning agent's context
   * as a short report instead of the thousands of steps that produced it. Ten of
   * them can finish inside a few seconds of each other, so this never calls
   * straight into the spawner's session: the report waits in the spawner's
   * queue, and the queue delivers it as the spawner's next turn, batched, in
   * order, and only when that thread is free to read it.
   */
  async reportPawnCompletion(
    projectId: string,
    pawn: Thread,
    purpose: string,
    output: string,
    context: { spawnerThreadId: string; retryAt?: number }
  ): Promise<void> {
    if (!pawn.coordinatorThreadId) return
    const retryNote =
      context.retryAt === undefined
        ? ''
        : `The app keeps this pawn queued and resumes it at ${new Date(context.retryAt).toISOString()}. Do not spawn it again.`
    const text = [
      `Pawn agent ${pawn.title} finished its task.`,
      purpose ? `Purpose: ${purpose}.` : '',
      'Read its report, inspect the files it touched, and commit the work you accept: when creating these types of agents, they are not to commit, you are the one to validate and commit their work. But do not get it twisted, you are to commit your work every time you make a change, unless otherwise asked not to. Stage and commit only the paths it reported, by name, and never with git add -A or git commit -a. If you leave any reported path uncommitted, name every one of those paths and say why.',
      output || 'The pawn agent returned no message.',
      retryNote
    ]
      .filter(Boolean)
      .join('\n\n')
    await this.host.units['delegation-reports'].enqueue({
      projectId,
      threadId: context.spawnerThreadId,
      kind: 'pawn',
      text,
      action: `Pawn finished · ${pawn.title}`.slice(0, 120),
      body: output.slice(0, 20_000)
    })
  }
}
