import type { AssistantReportingPatch } from '../../../lib/assistant-authoring'
import { Logger } from '../../system/logger'
import {
  broadcastAssistantCheckpointChanged,
  broadcastAssistantsChanged
} from '../../scheduler/assistant-events'
import { broadcastThreadUpdate } from '../thread-events'
import { validateEntityId } from '../../ipc/ipc-validation'
import {
  ASSISTANT_AUTHORING_DECISION_LIMIT,
  assistantAuthoringContext,
  assistantAuthoringProgressContext,
  assistantKnowledgeUpdateContext
} from '../../../lib/assistant-authoring'
import { ASSISTANT_VOICE_INSTRUCTION } from '../../../lib/assistant-voice'
import { assistantRunContext } from '../../../lib/assistant-run'
import type {
  AgentMessage,
  AgentProviderIssue,
  UsageBearingMessage,
  ThreadStatus,
  Thread,
  ThreadSettings,
  ThinkingLevel,
  UsageEventCost,
  UsageEventDetails,
  UsageEventFeature,
  UsagePricingProvenance,
  Assistant,
  AssistantAgents
} from '../../../lib/types'
import {
  ASSISTANT_SETUP_TITLE,
  ASSISTANT_SPACE_ID,
  isAssistantSetupThread,
  assistantKnowledgeComplete
} from '../../../lib/types'
import { nextAssistantModel, settingsWithAssistantModel } from '../../../lib/assistant-agents'
import { delegationAuthor } from '../chat-engine-don'
import { teammateAuthor, writeTeammateLine } from '../delegation-lines'
import { writeAssistantReport, type AssistantReportFile } from '../assistant-report-service'
import { assistantReportIsTerminal, isAssistantReportThread } from '../../../lib/assistant-reports'
import type { SessionInfo } from './chat-engine-types'
import { rawErrorMessage } from './chat-engine-errors'
import { assistantText, formatInterviewDecisions } from './chat-engine-message-text'
import { assistantTurnCostAccounting } from './chat-engine-pure'
import type { ChatEngine } from '../chat-engine'

/** ChatEngine assistant-authoring: one concern, moved verbatim from the composition root. */
export class ChatEngineAssistantAuthoring {
  constructor(private readonly host: ChatEngine) {}

  /**
   * Whether a turn belongs to an assistant's Getting started authoring interview:
   * an assistant-space thread whose assistant has no knowledge yet. Derived from the
   * thread every turn and never memoized, so the interview ends the moment the
   * knowledge is saved.
   */
  async isAssistantAuthoringThread(thread: Thread | null | undefined): Promise<boolean> {
    return (await this.assistantConversation(thread)) === 'authoring'
  }

  /**
   * Which assistant conversation a thread is on, when it is one of the three. The
   * single source of truth for them, so a turn can never be read as two at once:
   *
   * - `authoring`: a thread of an assistant that still has no knowledge, the Getting
   *   started interview that drafts it. The user confirms the recap and the app
   *   saves the assistant from it.
   * - `update`: the Getting started thread of an assistant that is already saved.
   *   The user is back to tweak the knowledge, the schedule, or the connections, so
   *   the turn carries the editing contract and never runs the assistant.
   * - `run`: any other thread of a saved assistant. This is where the assistant
   *   actually runs, and what carries the knowledge plus the self-provisioning
   *   contract.
   *
   * `null` for every thread that belongs to no assistant.
   */
  async assistantConversation(
    thread: Thread | null | undefined
  ): Promise<'authoring' | 'update' | 'run' | null> {
    if (!thread || thread.projectId !== ASSISTANT_SPACE_ID || !thread.assistantId) return null
    const assistant = await this.host.state.assistantRepo.getViaWorker(thread.assistantId)
    if (!assistant) return null
    // An assistant with no knowledge cannot run, so every one of its threads is the
    // interview, exactly as before the Getting started thread's flag existed.
    if (!assistantKnowledgeComplete(assistant)) return 'authoring'
    // An assistant's Getting started thread is its later editing host, never a run:
    // runs are dispatched on their own run threads.
    return isAssistantSetupThread(thread) ? 'update' : 'run'
  }

  /**
   * The contract for a turn on an assistant's Getting started thread: the authoring
   * interview while the assistant still has no knowledge, and the editing contract
   * once it is saved.
   *
   * The authoring form carries the interview's own app-owned state beside it: the
   * checkpoint the agent keeps current and every answer the user already
   * submitted.
   *
   * The contract is a property of the thread, so the engine composes it rather
   * than the composer: a resend from the message editor, a steer, or a queued
   * delivery reaches the agent with the same contract as a fresh composer send.
   * It rides the system prompt instead of the user message because every
   * harness rewrites that prompt each turn, while text appended to a user
   * message is kept in the harness transcript and replayed once more on every
   * later turn.
   *
   * Re-injecting the checkpoint and the decision ledger is what makes the
   * interview survive a mid-way model or harness switch: the replacement session
   * starts with the app's record of the interview instead of only a budgeted
   * recap of the transcript, so it resumes the conversation instead of re-asking
   * questions the user already answered.
   */
  async assistantAuthoringInstruction(
    projectId: string,
    threadId: string,
    thread: Thread | null | undefined
  ): Promise<string | undefined> {
    const conversation = await this.assistantConversation(thread)
    // Only the two Getting started conversations have a contract here: a run
    // thread carries the run contract instead, and the app's own next-steps turn
    // on a task thread carries none.
    if ((conversation !== 'authoring' && conversation !== 'update') || !thread?.assistantId) {
      return undefined
    }
    const assistant = await this.host.state.assistantRepo.getViaWorker(thread.assistantId)
    if (!assistant) return undefined
    // The assistant is saved, so this is no longer an interview: the user is back
    // to tweak the knowledge, the schedule, or the connections, and the saved state
    // is what the agent revises. The interview checkpoint belongs to the authoring
    // conversation, so it is neither read nor injected here.
    if (conversation === 'update') {
      return [this.assistantPersonaContext(), assistantKnowledgeUpdateContext(assistant)]
        .filter(Boolean)
        .join('\n\n')
    }
    const [checkpoint, messages] = await Promise.all([
      this.host.state.assistantAuthoringCheckpoints
        .read(assistant.id)
        .catch((error: unknown): string | null => {
          Logger.error('Getting started checkpoint could not be read:', error)
          return null
        }),
      this.host.threadManager.loadMessageRecords(projectId, threadId)
    ])
    const decisions = formatInterviewDecisions(messages, ASSISTANT_AUTHORING_DECISION_LIMIT)
    return [
      this.assistantPersonaContext(),
      assistantAuthoringContext(assistant),
      assistantAuthoringProgressContext({ checkpoint, decisions })
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  /** Persist the clock choice while setup is still underway. */
  async saveAssistantSchedule(assistantId: string, scheduled: boolean): Promise<void> {
    if (!(await this.host.state.assistantRepo.getViaWorker(assistantId))) {
      throw new Error('The assistant no longer exists')
    }
    this.host.state.assistantRepo.updateScheduled(assistantId, scheduled, Date.now())
    broadcastAssistantsChanged(await this.host.state.assistantRepo.listViaWorker())
  }

  /** Save settled reporting fields and publish the live panel state. */
  async saveAssistantReporting(
    assistantId: string,
    reporting: AssistantReportingPatch
  ): Promise<void> {
    if (!(await this.host.state.assistantRepo.getViaWorker(assistantId))) {
      throw new Error('The assistant no longer exists')
    }
    this.host.state.assistantRepo.updateReporting(assistantId, reporting, Date.now())
    broadcastAssistantsChanged(await this.host.state.assistantRepo.listViaWorker())
  }

  /**
   * Record the name the conversation settles for the assistant.
   *
   * The user names their assistant in the first answer of the setup conversation,
   * and waiting for the recap to save would leave every surface calling it "New
   * assistant" for the whole interview. This writes the name straight onto the row
   * and broadcasts the assistant list, so the sidebar, the panel, the tab and the
   * thread's own head rename themselves as the answer lands. The capability that
   * calls it is bound to the live authoring turn, so the write is app-owned and the
   * agent never names an id.
   *
   * How the assistant behaves is not written here: it is the `Personality` section
   * of the knowledge, which the recap saves with the rest of the instructions.
   */
  async saveAssistantIdentity(assistantId: string, identity: { name: string }): Promise<void> {
    const updated = await this.host.state.assistantRepo.updateIdentity(
      assistantId,
      identity,
      Date.now()
    )
    if (!updated) return
    broadcastAssistantsChanged(await this.host.state.assistantRepo.listViaWorker())
  }

  /**
   * Open the Getting started conversation of a recruited teammate.
   *
   * This is the orchestrator building its own team. The assistant row is created by
   * the caller, which owns the directory, and carries the instruction set Don wrote
   * for it, so nothing is left to interview: the teammate is complete the moment it
   * exists and the work Don dispatches to it is a real run.
   *
   * This opens the other half: the pinned Getting started thread that hosts the
   * teammate's knowledge for later revisions. Nothing is written into it and no
   * model turn is spent on it, because a hire happens on a thread the user never
   * opened: its announcement belongs in Don's conversation, and an authoring
   * interview there would ask a card nobody answers and leave a teammate that can
   * never run.
   */
  async openRecruitedAssistantConversation(input: {
    assistant: Assistant
    /** What the teammate is for, in the words of whoever hired it. */
    purpose: string
    /** The work waiting for it, in the user's own words. */
    request?: string
    /** The settings of the conversation the hire came from, inherited by the new
     *  thread. */
    settings: ThreadSettings
    /**
     * The conversation that asked for the hire, when an assistant did instead of
     * the user.
     *
     * A hiring is work Don started on the user's behalf, so the new thread is a
     * dispatched child of Don's conversation: its notifications are suppressed, its
     * wait for an answer is drawn in Don's thread under the new teammate's name,
     * and its settle is reported there rather than left on a row the user never
     * opened. Without the origin the Getting started interview would sit in the
     * teammate's own thread and ask the user everything Don was meant to settle.
     */
    initiator?: { projectId: string; threadId: string }
  }): Promise<Thread> {
    const settings = input.settings
    const { thread, finalize } = this.host.threadManager.prepareCreateThread(
      {
        projectId: ASSISTANT_SPACE_ID,
        providerId: settings.providerId,
        title: ASSISTANT_SETUP_TITLE,
        titleSource: 'manual',
        settings,
        assistantId: input.assistant.id,
        // The flag is what pins the row, makes it the assistant's knowledge
        // thread, and keeps it out of eviction for the assistant's whole life.
        assistantGettingStarted: true,
        workingDirectory: '',
        ...(input.initiator
          ? {
              dispatchOrigin: {
                assistantId: input.assistant.id,
                assistantName: input.assistant.name,
                author: delegationAuthor(input.assistant),
                initiatorProjectId: input.initiator.projectId,
                initiatorThreadId: input.initiator.threadId,
                at: Date.now()
              }
            }
          : {})
      },
      {
        onEviction: (outcome) => {
          if (outcome.failedIds.length === 0) return
          Logger.error('Recruited assistant thread eviction failed', {
            assistantId: input.assistant.id,
            evictedId: outcome.evictedId,
            failedIds: outcome.failedIds.join(','),
            error: String(outcome.error)
          })
        }
      }
    )
    await finalize()
    broadcastThreadUpdate(thread)
    // The team grows where the request was made. The hiring is Don's own work, so
    // the new teammate says in Don's conversation that it exists, what it was
    // built for and that it is ready for the request. It never claims the work is
    // already with it: dispatch is Don's next call, after this creation returns,
    // so the handoff is announced by Don and only once it is accepted. Nothing
    // about the hire is ever left on this thread for the user to answer.
    await this.announceRecruitedTeammate(thread, input.assistant.name, input.purpose)
    return thread
  }

  /**
   * The line a freshly hired teammate speaks in the conversation that asked for it.
   *
   * Nobody interviews the user for a hire and nothing about it lives only on the
   * teammate's own row: the introduction lands under the teammate's own name in
   * Don's thread, which is where the user asked for the work, so a new teammate is
   * visible the moment it exists instead of after they go looking for it.
   *
   * This runs while the teammate is created, before the create result reaches Don
   * and before Don calls `cio_orchestrate_dispatch`, so the line may announce that
   * the teammate is built and ready, never that the work is already with it: that
   * handoff is Don's own line, sent once the dispatch is accepted.
   *
   * Best effort: the hire itself has already happened, so a line the app cannot
   * write must never fail the creation.
   */
  private async announceRecruitedTeammate(
    thread: Thread,
    name: string,
    purpose: string
  ): Promise<void> {
    const origin = thread.dispatchOrigin
    if (!origin) return
    const author = teammateAuthor(thread)
    if (!author) return
    const forWhat = purpose.trim()
    try {
      await writeTeammateLine(this.host, {
        author,
        thread,
        id: `don-hire-${thread.id}`,
        projectId: origin.initiatorProjectId,
        threadId: origin.initiatorThreadId,
        text: [
          `I'm ${name.trim() || author.name}. I was built for this: ${forWhat || 'the work you brought'}.`,
          'My instructions are written and I am ready to take the request.',
          `\n\n@thread:${thread.id}`
        ].join(' ')
      })
    } catch (error) {
      Logger.dev('Hire announcement skipped', {
        threadId: thread.id,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  /**
   * Replace an assistant's Getting started checkpoint. The capability that calls
   * this is bound to the live authoring turn, so the write is app-owned and the
   * agent never names a path. The open knowledge panel is told afterwards, so what
   * the interview has agreed is visible without reopening it.
   */
  async saveAssistantCheckpoint(assistantId: string, markdown: string): Promise<{ path: string }> {
    const saved = await this.host.state.assistantAuthoringCheckpoints.save(assistantId, markdown)
    broadcastAssistantCheckpointChanged(assistantId)
    return saved
  }

  /**
   * One assistant's Getting started checkpoint, for the knowledge panel. Read-only:
   * only the authoring agent writes it, and only through the capability bound to
   * its own turn.
   */
  async readAssistantCheckpoint(assistantId: string): Promise<string | null> {
    return this.host.state.assistantAuthoringCheckpoints.read(
      validateEntityId(assistantId, 'Assistant ID')
    )
  }

  /**
   * The self-provisioning contract for a turn on an assistant task whose assistant
   * already has its knowledge   a real run (scheduled or "Run now"), or a follow-up
   * on that task. The knowledge is the instruction set; this contract covers a
   * connection the assistant needs that is not set up in this session: the agent
   * supplies it itself and asks the user for what only the user can give,
   * instead of ending the turn by pointing at the Connections tab.
   *
   * Derived from the thread every turn and never memoized, so it is the same
   * whether the run is dispatched by the scheduler, a missed-run "Run now", or a
   * user message on the task.
   */
  async assistantRunHiddenContext(thread: Thread | null | undefined): Promise<string | undefined> {
    if ((await this.assistantConversation(thread)) !== 'run') return undefined
    const assistant = thread?.assistantId
      ? await this.host.state.assistantRepo.getViaWorker(thread.assistantId)
      : null
    if (!assistant) return undefined
    return assistantRunContext(assistant)
  }

  /**
   * The persona layer for any turn on an assistant's own threads: how it talks.
   * It rides ahead of the knowledge, so an assistant sounds like itself while it is
   * setting up, while the user is changing what it knows, and when it runs.
   *
   * Who the user asked the assistant to be is not a layer of its own: it is the
   * `Personality` section at the top of the knowledge, so it arrives with the
   * document the user edits.
   *
   * The voice rule is unconditional: it is what makes an assistant's answer read
   * as a message from a person rather than a report, and the Assistant view is
   * used by people who did not come here to read a report.
   */
  assistantPersonaContext(): string {
    return ASSISTANT_VOICE_INSTRUCTION
  }

  /**
   * The layers a task turn carries for the assistant that owns it: the persona,
   * then the knowledge the assistant and the user wrote together.
   *
   * The knowledge is the assistant's instruction set and changes only when the
   * user edits the assistant, so it belongs in the system prompt beside the
   * contract rather than on each scheduled run's message, where every run would
   * append another copy to the harness transcript. Putting it here also means a
   * follow-up turn still carries the instruction set the contract refers to,
   * even after a session rotation dropped the run messages from the native
   * transcript.
   */
  async assistantPersonaLayers(thread: Thread | null | undefined): Promise<string | undefined> {
    if (!thread || thread.projectId !== ASSISTANT_SPACE_ID || !thread.assistantId) return undefined
    const assistant = await this.host.state.assistantRepo.getViaWorker(thread.assistantId)
    if (!assistant || !assistantKnowledgeComplete(assistant)) return undefined
    return [this.assistantPersonaContext(), assistant.knowledge.trim()]
      .filter((layer) => layer.length > 0)
      .join('\n\n')
  }

  /**
   * Register the resolver that supplies an assistant task's assistant model set.
   * A scheduled assistant run that hits a provider failure falls over to the
   * assistant's next model instead of waiting out the failed provider's reset.
   */
  attachAssistantAgentsResolver(
    resolver: (task: Thread) => Promise<AssistantAgents | undefined>
  ): void {
    this.host.state.assistantAgentsResolver = resolver
  }

  /**
   * Wire the assistant run-outcome recorder. Fired when a turn on an assistant
   * task settles with its final thread status, so the assistant manager can stamp
   * the task's last successful run once the run actually completes.
   */
  attachAssistantRunSettledRecorder(
    recorder: ((threadId: string, status: ThreadStatus) => void | Promise<void>) | null
  ): void {
    this.host.state.assistantRunSettled = recorder
  }

  /**
   * File one settled assistant run's report as a durable Markdown file under
   * `reports/` in the assistant's own workspace.
   *
   * Only a run that declared a report through the report capability reaches the
   * write: the app never derives a report from an ordinary answer, so a question,
   * a check-in or a chat reply leaves no file and is never dressed up as a report.
   *
   * A thread is capped and evicted, so a report that only ever lived in the run
   * transcript disappears with it. Swallowed on error: the durable copy is
   * best-effort bookkeeping and must never block or fail the turn's finalization.
   *
   * The filed file is returned rather than announced here. Announcing belongs to
   * the citations unit, which publishes one row for everything the turn left
   * behind, and the report joins it because its path is app-owned.
   */
  async captureAssistantReport(
    thread: Thread,
    turnAssistant: AgentMessage | undefined,
    status: ThreadStatus
  ): Promise<{ title: string; citation: string } | null> {
    const declared = this.host.state.declaredAssistantReports.get(thread.id)
    this.host.state.declaredAssistantReports.delete(thread.id)
    if (!declared) return null
    if (!isAssistantReportThread(thread)) return null
    if (!assistantReportIsTerminal(status)) return null
    if (!turnAssistant) return null
    const report = (declared.markdown ?? assistantText(turnAssistant)).trim()
    if (report.length === 0) return null
    const written = await this.writeAssistantReportFor(thread, declared.title, report, status)
    return written ? { title: declared.title, citation: written.citation } : null
  }

  async writeAssistantReportFor(
    thread: Thread,
    title: string,
    report: string,
    status: ThreadStatus
  ): Promise<AssistantReportFile | null> {
    try {
      const assistant = thread.assistantId
        ? await this.host.state.assistantRepo.getViaWorker(thread.assistantId)
        : null
      // A run's own title is just its start time, so the report's header names the
      // task it ran for. A turn on the task's own thread is already titled.
      let taskTitle = thread.title
      if (thread.assistantTaskId) {
        const task = await this.host.threadManager.getThread(
          thread.projectId,
          thread.assistantTaskId
        )
        if (task) taskTitle = task.title
      }
      return await writeAssistantReport(this.host.storage, {
        thread,
        title,
        taskTitle,
        assistantName: assistant?.name,
        priority: assistant?.priority,
        report,
        status,
        at: Date.now()
      })
    } catch (error) {
      Logger.error('Assistant report could not be written to disk', {
        threadId: thread.id,
        error: rawErrorMessage(error)
      })
      return null
    }
  }

  /**
   * Hold the report a run declared for this turn. The capability that calls this
   * is bound to the live run turn, so the app owns the path and the file is
   * written when the turn actually settles.
   */
  declareAssistantReport(
    threadId: string,
    title: string,
    markdown?: string
  ): { status: 'queued'; title: string } {
    this.host.state.declaredAssistantReports.set(threadId, {
      title,
      ...(markdown ? { markdown } : {})
    })
    return { status: 'queued', title }
  }

  /**
   * Create the fresh thread one assistant run executes on.
   *
   * Every scheduled fire and every manual "Run now" gets its own thread: a run
   * never lands in the task's own conversation, so the task's history stays the
   * user's and a run's transcript carries only that execution. The run thread
   * inherits the task's assistant (so the engine keeps composing the assistant's
   * knowledge and the run contract into its system prompt) and links back to the
   * task through `assistantTaskId`. It is created with the settings the run
   * will actually use, so opening the run shows the model it ran on.
   */
  async createAssistantRunThread(input: {
    task: Thread
    title: string
    settings?: ThreadSettings
    automatic?: boolean
  }): Promise<Thread> {
    const { thread, finalize } = this.host.threadManager.prepareCreateThread(
      {
        projectId: ASSISTANT_SPACE_ID,
        providerId: input.task.providerId,
        title: input.title,
        // A run's title is its time, never a prompt-derived label: it is the
        // row's identity under the task, not a conversation title.
        titleSource: 'manual',
        workingDirectory: input.task.workingDirectory,
        settings: input.settings ?? input.task.settings,
        assistantId: input.task.assistantId,
        assistantTaskId: input.task.id,
        ...(input.automatic === true ? { assistantScheduledRun: true } : {}),
        // The run works where its task does: inheriting the binding is what
        // makes the run's session, file tree and receipt read the project
        // checkout, and what lets the park gate refuse an unusable scope.
        boundScope: input.task.boundScope
      },
      {
        onEviction: (outcome) => {
          if (outcome.failedIds.length === 0) return
          Logger.error('Assistant run thread eviction failed', {
            taskId: input.task.id,
            evictedId: outcome.evictedId,
            failedIds: outcome.failedIds.join(','),
            error: String(outcome.error)
          })
        }
      }
    )
    await finalize()
    // The run's starting commit is recorded once, now, so its receipt can answer
    // what this run did rather than what the checkout happens to contain when the
    // user opens it. A checkout that cannot be read leaves no base, which the
    // receipt states instead of inventing one.
    if (thread.boundScope) {
      const scope = thread.boundScope
      try {
        const path = await this.host.units['thread-lifecycle'].resolveThreadPath(
          ASSISTANT_SPACE_ID,
          thread.id
        )
        const head = await this.host.gitHeadCommit?.(path)
        if (head) {
          await this.host.threadManager.setRunBase(ASSISTANT_SPACE_ID, thread.id, {
            sha: head,
            projectId: scope.projectId,
            scopeBucketId: scope.scopeBucketId,
            recordedAt: Date.now()
          })
        }
      } catch (error) {
        Logger.dev('Assistant run base could not be recorded', {
          threadId: thread.id,
          error: rawErrorMessage(error)
        })
      }
    }
    // The sidebar draws the run's row from this broadcast the moment it
    // exists, so it must reach every renderer.
    broadcastThreadUpdate(thread)
    return thread
  }

  /**
   * Move an assistant task whose assistant carries fallback models onto the next
   * one and re-run it immediately, instead of parking the thread for the failed
   * provider's reset window.
   *
   * The model is persisted onto the thread before the resume, so the re-run
   * reads it from the thread's own settings like any other turn. A current
   * model that is not part of the assistant's set is left untouched: that is the
   * user's own pick, and an assistant's fallbacks never override it. Returns true
   * when a fallback was armed.
   *
   * One resume per thread is in flight at a time, and a resume that could not
   * even be dispatched advances to the next candidate instead of only logging:
   * a released session or a dead server must not strand the assistant on the
   * model that just failed.
   */
  async tryAssistantModelFallback(
    info: SessionInfo,
    sessionId: string,
    issue: AgentProviderIssue
  ): Promise<boolean> {
    return this.runAssistantModelFallback(info, sessionId, issue)
  }

  private async runAssistantModelFallback(
    info: SessionInfo,
    sessionId: string,
    issue: AgentProviderIssue,
    originalSettings?: ThreadSettings
  ): Promise<boolean> {
    const resolver = this.host.state.assistantAgentsResolver
    if (!resolver) return false
    let thread: Thread | null
    try {
      thread = await this.host.threadManager.getThread(info.projectId, info.threadId)
    } catch (error) {
      Logger.error('Assistant model fallback could not read the thread:', error)
      return false
    }
    if (!thread || thread.archived) return false
    // Fallbacks belong to unattended scheduled runs. A task conversation, a new
    // thread the user opened, or a manual run keeps the model and harness the
    // user chose, even when the assistant carries fallback models.
    if (!thread.assistantScheduledRun) return false
    // Only the thread's own live session may fall over. A provider failure is
    // broadcast for every session ever bound to the thread, and advancing once
    // per bound session would skip straight past the first fallback.
    if (thread.sessionId !== sessionId) return false
    const settings = thread.settings
    if (!settings) return false
    const restoreTo = originalSettings ?? settings
    // One fallback at a time per thread. The same provider failure is reported
    // more than once (the session event, the idle finalization, the rejected
    // send), and a second call landing while the first resume is still in
    // flight reads the model the first one just wrote and arms the candidate
    // AFTER it, skipping a model and racing two sends onto one thread.
    const fallbackKey = `${info.projectId}:${info.threadId}`
    if (this.host.state.assistantFallbackResumes.has(fallbackKey)) return true
    // Claim the thread before awaiting the assistant resolver: two provider
    // failure callbacks landing together must not both read the same model,
    // persist two candidates, and race two resumes onto one thread.
    this.host.state.assistantFallbackResumes.add(fallbackKey)
    let next: ReturnType<typeof nextAssistantModel>
    try {
      next = nextAssistantModel(settings, await resolver(thread))
    } catch (error) {
      this.host.state.assistantFallbackResumes.delete(fallbackKey)
      Logger.error('Assistant model fallback could not resolve the next model:', error)
      return false
    }
    if (!next) {
      this.host.state.assistantFallbackResumes.delete(fallbackKey)
      await this.restoreAssistantFallbackSettings(
        info.projectId,
        info.threadId,
        restoreTo,
        settings
      )
      return false
    }
    const candidateSettings = settingsWithAssistantModel(settings, next)
    try {
      await this.host.threadManager.updateSettings(info.projectId, info.threadId, candidateSettings)
    } catch (error) {
      this.host.state.assistantFallbackResumes.delete(fallbackKey)
      Logger.error('Assistant model fallback could not be persisted:', error)
      return false
    }
    Logger.info('Assistant task falling back to the next assistant model', {
      projectId: info.projectId,
      threadId: info.threadId,
      harnessId: next.harnessId,
      providerId: next.providerId,
      modelId: next.modelId,
      issueKind: issue.kind
    })
    const restoreOriginal = async (): Promise<void> => {
      await this.restoreAssistantFallbackSettings(
        info.projectId,
        info.threadId,
        restoreTo,
        candidateSettings
      )
    }
    // Release the claim, then advance: the next candidate is read from the
    // model that just failed to dispatch. The chain ends when the assistant has
    // nothing left to try, and the thread goes back to the settings its live
    // session actually uses instead of keeping a fallback that never ran.
    const advance = async (): Promise<void> => {
      this.host.state.assistantFallbackResumes.delete(fallbackKey)
      try {
        const armed = await this.runAssistantModelFallback(info, sessionId, issue, restoreTo)
        if (!armed) await restoreOriginal()
      } catch (error) {
        Logger.error('Assistant model fallback recovery failed:', error)
        await restoreOriginal()
      }
    }
    // Fire-and-forget: the resume re-enters this engine's own send pipeline,
    // and its first statement awaits, so the failing turn unwinds first.
    void this.host.units['thread-lifecycle']
      .resumeAssistantFallback({
        projectId: info.projectId,
        threadId: info.threadId,
        sessionId
      })
      .then(async (outcome) => {
        if (outcome === 'dispatched') {
          this.host.state.assistantFallbackResumes.delete(fallbackKey)
          return
        }
        if (outcome === 'busy') {
          // A live turn already owns the session, so arming another model under
          // it would race it. Put the original model back and stop here.
          this.host.state.assistantFallbackResumes.delete(fallbackKey)
          await restoreOriginal()
          Logger.info('Assistant model fallback left a live turn alone', {
            projectId: info.projectId,
            threadId: info.threadId,
            modelId: next.modelId
          })
          return
        }
        Logger.info('Assistant model fallback could not resume the task:', {
          projectId: info.projectId,
          threadId: info.threadId,
          harnessId: next.harnessId,
          providerId: next.providerId,
          modelId: next.modelId
        })
        await advance()
      })
      .catch(async (error) => {
        Logger.error('Assistant model fallback resume failed:', error)
        await advance()
      })
    return true
  }

  /**
   * Put the pre-fallback settings back after a fallback that never dispatched.
   *
   * Only when the thread still carries the candidate this attempt wrote: a user
   * or another path that changed the model meanwhile owns the new value. Leaving
   * the unrun candidate persisted made the thread advertise antigravity while
   * its pi session kept running, and the next scheduled retry was then refused
   * as a harness switch the user never made.
   */
  private async restoreAssistantFallbackSettings(
    projectId: string,
    threadId: string,
    originalSettings: ThreadSettings,
    expectedSettings: ThreadSettings
  ): Promise<void> {
    try {
      const current = await this.host.threadManager.getThread(projectId, threadId)
      if (!current?.settings) return
      if (JSON.stringify(current.settings) !== JSON.stringify(expectedSettings)) return
      if (JSON.stringify(current.settings) === JSON.stringify(originalSettings)) return
      await this.host.threadManager.updateSettings(projectId, threadId, originalSettings)
      Logger.info('Assistant model fallback restored the original model', {
        projectId,
        threadId,
        harnessId: originalSettings.harnessId,
        providerId: originalSettings.providerId,
        modelId: originalSettings.modelId
      })
    } catch (error) {
      Logger.error('Assistant model fallback could not restore the original model:', error)
    }
  }

  /**
   * Record one assistant turn in the durable usage ledger.
   *
   * Shared by real thread turns, nested sub-agent worker sessions and
   * disposable sessions, so every assistant message that reports usage reaches
   * the same place with the same cost accounting. The event id is derived from
   * the feature and the message, and the ledger ignores a replayed id, which is
   * what lets the sub-agent sweep run repeatedly without double counting.
   */
  recordAssistantUsageEvent(input: {
    idPrefix: string
    threadId: string
    /** Stated project for work with no owning thread, taken from the caller. */
    projectId: string | null
    parentTurnId: string
    feature: UsageEventFeature
    featureCallId: string
    message: UsageBearingMessage
    /** Whole-turn cost when the caller folded several responses into one row. */
    cost?: UsageEventCost
    /**
     * Rewrite this turn's row instead of appending. Set by the turn-scoped
     * caller, whose aggregate already covers every response the row holds.
     */
    replace?: boolean
    thinkingLevelFallback: ThinkingLevel | null
    failure?: string
  }): void {
    const { message } = input
    const normalizedUsage = message.normalizedUsage
    const details: UsageEventDetails = {
      id: `${input.idPrefix}:${message.id}`,
      threadId: input.threadId,
      parentTurnId: input.parentTurnId,
      featureCallId: input.featureCallId,
      attempt: 1,
      feature: input.feature,
      projectId: input.projectId,
      harnessId: message.harnessId ?? null,
      accountId: message.accountId ?? null,
      providerId: message.providerId ?? null,
      modelId: message.modelId ?? null,
      thinkingLevel: message.thinkingLevel ?? input.thinkingLevelFallback,
      utilityId: null,
      rawProviderUsage: normalizedUsage?.rawProviderUsage ?? {},
      tokens: normalizedUsage
        ? {
            uncachedInput: normalizedUsage.uncachedInput,
            cachedInput: normalizedUsage.cachedInput,
            cacheWrite: normalizedUsage.cacheWrite,
            output: normalizedUsage.output,
            reasoning: normalizedUsage.reasoning
          }
        : {
            uncachedInput: null,
            cachedInput: null,
            cacheWrite: null,
            output: null,
            reasoning: null
          },
      rawTotal: normalizedUsage?.rawTotal ?? null,
      totalSemantics: normalizedUsage?.totalSemantics ?? 'unavailable',
      toolFeeUsd: null,
      success: !input.failure && !message.error,
      retryCause: input.failure ?? message.error ?? null,
      durationMs: Math.max(
        0,
        Math.floor((message.completedAt ?? message.createdAt) - message.createdAt)
      ),
      createdAt: message.completedAt ?? message.createdAt
    }
    let cost: UsageEventCost
    if (input.cost) {
      cost = input.cost
    } else {
      const { costUsd, costStatus } = assistantTurnCostAccounting(message)
      cost =
        costUsd === null
          ? { costStatus: 'unavailable', costUsd: null, pricingProvenance: null }
          : {
              costStatus: costStatus === 'estimated' ? 'estimated' : 'known',
              costUsd,
              pricingProvenance:
                message.costProvenance ??
                ({
                  source: 'provider',
                  currency: 'USD',
                  capturedAt: message.completedAt ?? message.createdAt
                } satisfies UsagePricingProvenance)
            }
    }
    if (input.replace) this.host.state.usageRepo.recordReplacingEvent({ ...details, ...cost })
    else this.host.state.usageRepo.recordEvent({ ...details, ...cost })
  }
}
