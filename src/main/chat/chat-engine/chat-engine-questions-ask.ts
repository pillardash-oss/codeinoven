import { createHash, randomUUID } from 'crypto'
import { Logger } from '../../system/logger'
import {
  BRAINSTORM_CREATE_DOCUMENT_ANSWER,
  brainstormDocumentQuestion,
  isBrainstormDocumentQuestion
} from '../../../lib/brainstorm/brainstorm-alignment'
import { DEFAULT_HARNESS } from '../../../lib/harness-default'
import { validateBoundedString, validateEntityId } from '../../ipc/ipc-validation'
import { InactiveQuestionTurnError, QuestionRequestGoneError } from '../../drivers/driver.interface'
import type { HarnessDriver } from '../../drivers/driver.interface'
import { utilitySuggestionResolution } from '../../../lib/utility-suggestion'
import { mcpSignInResolution } from '../../../lib/mcp-sign-in'
import type { AgentQuestionGatewayResolution } from '../../../lib/agent-question-request'
import type { AgentQuestionRequestContext } from '../../utilities/utility-orchestration-service'
import type {
  AgentEvent,
  AgentMessage,
  AgentQuestion,
  AgentQuestionResolution,
  AgentSecretDraft,
  PendingAgentQuestionRequest,
  Thread
} from '../../../lib/types'
import type { HandedOffQuestion } from '../thread-transfer-service/thread-transfer-attention'
import type { PendingQuestionInfo } from './chat-engine-types'
import { QUESTION_ANSWER_MESSAGE_PREFIX } from './chat-engine-message-text'
import { DEFAULT_QUESTION_TIMEOUT_MS } from './chat-engine-constants'
import { broadcastThreadMessagesChanged } from '../thread-events'
import {
  assertQuestionIndex,
  inactiveQuestionDecision,
  recommendedQuestionAnswer,
  isSecretQuestion,
  validateQuestionAnswers
} from './chat-engine-pure'
import { ChatEngine } from '../chat-engine'

/** ChatEngine questions-ask: one concern, moved verbatim from the composition root. */
export class ChatEngineQuestionsAsk {
  constructor(private readonly host: ChatEngine) {}

  /**
   * Surface one app-owned `cio_ask_user` card and wait for the user's answers.
   *
   * The gateway tool call stays open while the card is on screen, so the tool
   * result carries the user's real answers back to the model and the same turn
   * continues. This is the rich question path for harnesses whose native
   * question tool cannot carry option descriptions, instructions or visuals.
   */
  async requestAgentQuestion(
    questions: AgentQuestion[],
    context: AgentQuestionRequestContext
  ): Promise<AgentQuestionGatewayResolution> {
    const requestId = `cio-question-${randomUUID()}`
    const pending = this.host.registerPendingQuestion(
      context.harnessId,
      context.projectId,
      context.threadId,
      context.projectPath,
      {
        requestId,
        sessionId: context.sessionId,
        questions
      },
      await this.host.units['questions'].pendingQuestionTimeoutMs()
    )
    const settled = new Promise<AgentQuestionGatewayResolution>((resolve) => {
      pending.settleAgentQuestion = resolve
    })
    await this.host.threadManager.setStatus(
      context.projectId,
      context.threadId,
      'awaiting_approval',
      {
        read: false
      }
    )
    this.host.broadcast({
      type: 'question.asked',
      sessionId: context.sessionId,
      requestId,
      questions: pending.request.questions
    })
    const resolution = await settled
    const driver = this.host.units['turns-dispatch'].driverForRuntime(
      context.harnessId,
      this.host.sessionRegistry.get(context.sessionId)?.accountId
    )
    if (
      pending.resumeAgentQuestionAfterSettlement &&
      driver &&
      !this.questionAnswerCanReachLiveTurn(pending, driver)
    ) {
      await this.resumeAfterInactiveAgentQuestion(pending, resolution)
    }
    return resolution
  }

  /** Resume the thread when a gateway question card settles after its turn ended. */
  private async resumeAfterInactiveAgentQuestion(
    pending: PendingQuestionInfo,
    resolution: AgentQuestionGatewayResolution
  ): Promise<void> {
    await this.host.units['turns-sessions'].awaitInactiveResumeIdleFinalization(pending)
    await this.host.units['questions']
      .settleUnresumableQuestionTurn(pending.request.sessionId)
      .catch((error: unknown) => Logger.error('Gateway question turn settlement failed:', error))
    const thread = await this.host.threadManager.getThread(
      pending.request.projectId,
      pending.request.threadId
    )
    if (!thread?.settings) {
      throw new Error(`Thread settings are unavailable: ${pending.request.threadId}`)
    }
    const decision = inactiveQuestionDecision(
      pending.request.questions,
      resolution.status === 'dismissed' ? 'dismissed' : 'answered',
      resolution.status === 'dismissed' ? undefined : resolution.answers
    )
    await this.host.sendPrompt(
      pending.request.projectId,
      pending.request.threadId,
      thread.settings,
      decision.prompt,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'internal',
      resolution.status === 'answered' ? undefined : decision.presentation
    )
  }

  /** Answer a pending question from the agent. */
  async answerQuestion(
    projectId: string,
    threadId: string,
    requestId: string,
    answers: string[][]
  ): Promise<void> {
    this.host.units['messages'].touchUserActivity()
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    const ovenThread = await this.host.threadManager.getThread(projectId, threadId)
    if (ovenThread && this.host.state.ovenChat.remote(ovenThread)) {
      await this.host.state.ovenChat.answer(ovenThread, requestId, answers)
      return
    }

    requestId = validateEntityId(requestId, 'Question request ID', 256)
    const pending = this.host.units['questions'].requirePendingQuestion(
      projectId,
      threadId,
      requestId
    )
    const safeAnswers = validateQuestionAnswers(answers, pending.request.questions)
    // An MCP sign-in card is app-owned too: the card already signed the user in
    // through the shared OAuth flow, so the answer settles the gateway connection
    // that hit the server's refusal instead of travelling to a harness. Nothing is
    // persisted from it: the retried tool call is the record the agent needs.
    if (pending.settleMcpSignIn) {
      await this.host.units['questions'].resolvePendingQuestion(
        pending,
        'answered',
        safeAnswers,
        async () => {
          pending.settleMcpSignIn?.(mcpSignInResolution(safeAnswers))
        }
      )
      return
    }
    // An app-owned `cio_ask_user` request has no harness dialog behind it: the
    // tool call is waiting on the gateway promise, so the submitted answers
    // settle it directly and the agent continues in the same turn.
    if (pending.settleAgentQuestion) {
      pending.resumeAgentQuestionAfterSettlement = true
      await this.persistQuestionAnswer(pending, safeAnswers)
      const answers = safeAnswers.map((values) => [...values])
      await this.host.units['questions'].resolvePendingQuestion(
        pending,
        'answered',
        safeAnswers,
        async () => {
          pending.settleAgentQuestion?.({
            status: 'answered',
            answers
          } satisfies AgentQuestionGatewayResolution)
        }
      )
      return
    }
    // An agent-proposed capability is an app-owned request with no harness behind
    // it: the user's choice settles the waiting gateway call here, and only the
    // gateway installs, and only on acceptance.
    if (pending.settleUtilitySuggestion) {
      pending.resumeUtilitySuggestionAfterSettlement = true
      await this.persistQuestionAnswer(pending, safeAnswers)
      // The user's own words are carried through, not flattened into a "no": a
      // reply that names a different server is an instruction, not a decline.
      const resolution = utilitySuggestionResolution(safeAnswers[0] ?? [])
      await this.host.units['questions'].resolvePendingQuestion(
        pending,
        'answered',
        safeAnswers,
        async () => {
          pending.settleUtilitySuggestion?.(resolution)
        }
      )
      return
    }
    // A card that arrived with a cross-instance transfer has no live dialog to
    // answer, and no driver holding it: the move stopped the turn that asked. The
    // answer continues the persisted session instead, exactly like a question
    // whose provider process exited while its card was open.
    if (pending.transferred) {
      await this.persistQuestionAnswer(pending, safeAnswers)
      await this.host.units['questions'].resumeAfterInactiveQuestion(
        pending,
        'answered',
        safeAnswers
      )
      return
    }
    const driver = this.host.units['turns-dispatch'].driverForRuntime(
      pending.driverId,
      this.host.sessionRegistry.get(pending.request.sessionId)?.accountId
    )
    if (!driver) {
      throw new Error(`Harness driver is unavailable: ${pending.driverId}`)
    }
    await this.persistQuestionAnswer(pending, safeAnswers)
    const approvalIndex = pending.request.questions.findIndex((question) =>
      isBrainstormDocumentQuestion(question.prompt)
    )
    if (approvalIndex >= 0) {
      const workflow = await this.host.state.brainstormEngine.getWorkflowState(projectId, threadId)
      if (workflow?.entryChoice === 'brainstorm' && workflow.stage === 'drafting') {
        const round = await this.host.units['brainstorm-review'].brainstormAlignmentRound(
          projectId,
          threadId
        )
        const question = pending.request.questions[approvalIndex]
        const answer = safeAnswers[approvalIndex]?.[0]?.trim()
        if (
          pending.request.questions.length === 1 &&
          question?.prompt === brainstormDocumentQuestion(round.version) &&
          safeAnswers[approvalIndex]?.length === 1 &&
          (answer === BRAINSTORM_CREATE_DOCUMENT_ANSWER ||
            /^(?:yes|create document|yes, create (?:the )?document)[.!]?$/iu.test(answer ?? ''))
        ) {
          await this.host.state.brainstormAlignmentNotes.approve(round, requestId)
        } else {
          await this.host.state.brainstormAlignmentNotes.clearApproval(round)
        }
      }
    }
    try {
      await this.host.units['questions'].resolvePendingQuestion(
        pending,
        'answered',
        safeAnswers,
        () =>
          driver.replyToQuestion(
            pending.projectPath,
            pending.request.sessionId,
            requestId,
            safeAnswers
          )
      )
    } catch (error) {
      if (
        await this.reconcileUnanswerableQuestion(pending, 'answered', safeAnswers, error, driver)
      ) {
        return
      }
      throw error
    }
  }

  /**
   * Keep the user's exact question answers in the app-owned transcript instead
   * of relying on each harness to serialize its native question tool result.
   * The stable id makes retries idempotent.
   */
  async persistQuestionAnswer(pending: PendingQuestionInfo, answers: string[][]): Promise<void> {
    const decisions = pending.request.questions.map((question, index) => ({
      question: question.prompt,
      answers: answers[index] ?? []
    }))
    const digest = createHash('sha256')
      .update(
        [
          pending.request.projectId,
          pending.request.threadId,
          pending.request.sessionId,
          pending.request.requestId
        ].join('\n')
      )
      .digest('hex')
      .slice(0, 24)
    const messageId = `${QUESTION_ANSWER_MESSAGE_PREFIX}${digest}`
    const body = decisions
      .map(
        (decision, index) =>
          `${index + 1}. ${decision.question}\n${decision.answers.map((answer) => `   - ${answer}`).join('\n')}`
      )
      .join('\n')
    const transportText = [
      '[Authoritative agent question answer]',
      'The user explicitly submitted these answers. Preserve custom text exactly and treat each answered question as resolved unless a later user message changes it.',
      JSON.stringify(decisions)
    ].join('\n')
    const createdAt = Date.now()
    const message: AgentMessage = {
      id: messageId,
      role: 'user',
      origin: 'user',
      visibility: 'conversation',
      parts: [
        {
          type: 'user-presentation',
          id: `${messageId}-presentation`,
          messageID: messageId,
          presentation: { action: 'Answered agent question', body }
        }
      ],
      transportParts: [
        {
          type: 'text',
          id: `${messageId}-transport-text`,
          messageID: messageId,
          text: transportText
        }
      ],
      transportOrigin: 'user',
      createdAt,
      completedAt: createdAt
    }
    await this.host.threadManager.upsertMessages(
      pending.request.projectId,
      pending.request.threadId,
      [message],
      pending.request.sessionId
    )
    // This row is app-owned and lands mid-turn, where no provider event carries
    // it. A conversation already open on this thread learns about its mirror only
    // through `thread:messagesChanged`, and nothing else is guaranteed to fire
    // here: the record has to reach the screen before the answer's work does, or
    // the resumed trace paints above a decision the reader can no longer see.
    broadcastThreadMessagesChanged(pending.request.projectId, pending.request.threadId)
  }

  /** Reject a pending question and let the provider continue the active turn. */
  async dismissQuestion(projectId: string, threadId: string, requestId: string): Promise<void> {
    this.host.units['messages'].touchUserActivity()
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    const ovenThread = await this.host.threadManager.getThread(projectId, threadId)
    if (ovenThread && this.host.state.ovenChat.remote(ovenThread)) {
      await this.host.state.ovenChat.answer(ovenThread, requestId, null)
      return
    }

    requestId = validateEntityId(requestId, 'Question request ID', 256)
    const pending = this.host.pendingQuestions.get(requestId)
    if (
      !pending ||
      pending.request.projectId !== projectId ||
      pending.request.threadId !== threadId ||
      pending.resolving
    ) {
      // Discarding must always work: the request was auto-answered, answered in
      // another view, or its session was retired, so the question (or secret)
      // card only has to close. Never answer a dead card with an error.
      Logger.dev(`Ignoring dismissal of settled question request: ${requestId}`)
      return
    }
    if (pending.request.questions.some(isSecretQuestion)) {
      // An app-owned secret card has no harness side to reject: settle the
      // waiting tool call so the agent continues without the value.
      pending.resumeSecretAfterSettlement = true
      await this.host.units['questions'].resolvePendingQuestion(
        pending,
        'dismissed',
        undefined,
        async () => {
          pending.settleSecret?.({ status: 'dismissed', secrets: [] })
        }
      )
      return
    }
    if (pending.settleAgentQuestion) {
      pending.resumeAgentQuestionAfterSettlement = true
      await this.host.units['questions'].resolvePendingQuestion(
        pending,
        'dismissed',
        undefined,
        async () => {
          pending.settleAgentQuestion?.({
            status: 'dismissed',
            answers: pending.request.questions.map(() => [])
          } satisfies AgentQuestionGatewayResolution)
        }
      )
      return
    }
    if (pending.settleMcpSignIn) {
      // A sign-in card has no harness side either: declining it settles the
      // waiting connection as un-authorized so the agent continues without the
      // server instead of hanging on a request the user closed.
      await this.host.units['questions'].resolvePendingQuestion(
        pending,
        'dismissed',
        undefined,
        async () => {
          pending.settleMcpSignIn?.({ status: 'declined' })
        }
      )
      return
    }
    if (pending.settleUtilitySuggestion) {
      // A capability suggestion is app-owned too: the request id is the app's,
      // never one the harness issued, so rejecting it through the driver only
      // produces a "request is gone" error (and, on some harnesses, a failed
      // discard in the UI). Settle the waiting tool call as a decline instead.
      pending.resumeUtilitySuggestionAfterSettlement = true
      await this.host.units['questions'].resolvePendingQuestion(
        pending,
        'dismissed',
        undefined,
        async () => {
          pending.settleUtilitySuggestion?.({ decision: 'declined' })
        }
      )
      return
    }
    // A transferred card's dismissal has nothing to reject: the dialog it would
    // have cancelled belonged to the departing instance. The decision resumes the
    // persisted session so the agent continues without the answer it asked for.
    if (pending.transferred) {
      await this.host.units['questions'].resumeAfterInactiveQuestion(pending, 'dismissed')
      return
    }
    const driver = this.host.units['turns-dispatch'].driverForRuntime(
      pending.driverId,
      this.host.sessionRegistry.get(pending.request.sessionId)?.accountId
    )
    if (!driver) {
      throw new Error(`Harness driver is unavailable: ${pending.driverId}`)
    }
    if (
      pending.request.questions.some((question) => isBrainstormDocumentQuestion(question.prompt))
    ) {
      await this.host.state.brainstormAlignmentNotes.clearApproval(
        await this.host.units['brainstorm-review'].brainstormAlignmentRound(projectId, threadId)
      )
    }
    try {
      await this.host.units['questions'].resolvePendingQuestion(
        pending,
        'dismissed',
        undefined,
        () => driver.rejectQuestion(pending.projectPath, pending.request.sessionId, requestId)
      )
    } catch (error) {
      if (
        await this.reconcileUnanswerableQuestion(pending, 'dismissed', undefined, error, driver)
      ) {
        return
      }
      throw error
    }
  }

  /**
   * Settle a question the harness can no longer accept. Both outcomes mean the
   * card on screen is stale, so neither may reach the renderer as a failure:
   * `QuestionRequestGoneError` (the harness already dropped the request, for
   * example because the process holding it exited) closes it in place, and
   * `InactiveQuestionTurnError` (the owning turn process exited) resumes the
   * session with the user's decision instead of losing it. A dropped request is
   * only closed in place while its driver can still prove a live turn holds the
   * reply: when it cannot, the answer has nowhere to go, so the persisted
   * session is resumed with the decision rather than left idle on a card that
   * can never reach the agent.
   *
   * Returns false for an unrelated error, which the caller keeps propagating.
   */
  async reconcileUnanswerableQuestion(
    pending: PendingQuestionInfo,
    resolution: Extract<AgentQuestionResolution, 'answered' | 'dismissed' | 'timed_out'>,
    answers: string[][] | undefined,
    error: unknown,
    driver: HarnessDriver
  ): Promise<boolean> {
    if (error instanceof InactiveQuestionTurnError) {
      await this.host.units['questions'].resumeAfterInactiveQuestion(pending, resolution, answers)
      return true
    }
    if (error instanceof QuestionRequestGoneError) {
      if (!this.questionAnswerCanReachLiveTurn(pending, driver)) {
        await this.host.units['questions'].resumeAfterInactiveQuestion(pending, resolution, answers)
        return true
      }
      this.host.units['questions'].finalizePendingQuestion(
        pending.request.requestId,
        resolution,
        answers
      )
      return true
    }
    return false
  }

  /**
   * Whether an answer to a pending question can still reach a live turn. A
   * driver that can prove it has no registered turn (codex, pi) means the reply
   * would be written into a closed conversation; drivers without the probe are
   * assumed to still hold one, preserving the existing finalize behavior.
   */
  questionAnswerCanReachLiveTurn(pending: PendingQuestionInfo, driver: HarnessDriver): boolean {
    return driver.hasActiveTurn ? driver.hasActiveTurn(pending.request.sessionId) : true
  }

  /**
   * Merge provider-held questions into the authoritative pending-question queue.
   *
   * `preloadedThread` is the row an aggregate read already has: passing it skips
   * both row reads below (the Oven-routing probe and the post-readiness read).
   * `undefined` means "read it here" and `null` means "already known to be
   * absent", so every other call site keeps answering exactly as before.
   */
  async listQuestions(
    projectId: string,
    threadId: string,
    preloadedThread?: Thread | null
  ): Promise<PendingAgentQuestionRequest[]> {
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    const ovenThread =
      preloadedThread === undefined
        ? await this.host.threadManager.getThread(projectId, threadId)
        : preloadedThread
    if (ovenThread && this.host.state.ovenChat.remote(ovenThread))
      return this.host.state.ovenChat.questions(ovenThread)

    await this.host.threadCreation?.awaitReady(threadId)
    const thread =
      preloadedThread === undefined
        ? await this.host.threadManager.getThread(projectId, threadId)
        : preloadedThread
    if (!thread?.sessionId) return []
    // Pending provider questions belong to the thread's bound session, which
    // after a mid-run harness switch is owned by the original harness even
    // when settings point at a new one.
    const driverId =
      thread.sessionHarnessId ??
      this.host.sessionRegistry.get(thread.sessionId)?.driverId ??
      thread.settings?.harnessId ??
      DEFAULT_HARNESS
    const { driver, projectPath } = await this.host.resolve(
      projectId,
      driverId,
      threadId,
      thread.sessionAccountId ?? this.host.sessionRegistry.get(thread.sessionId)?.accountId
    )
    const providerRequests = await driver.listPendingQuestions(projectPath)
    const timeoutMs = (await this.host.storage.getConfig()).questionTimeoutMs
    for (const request of providerRequests) {
      if (request.sessionId !== thread.sessionId) continue
      const pending = this.host.registerPendingQuestion(
        driverId,
        projectId,
        threadId,
        projectPath,
        request,
        timeoutMs
      )
      if (
        (await this.host.units['runtime-workflows'].achievementOwnsDecisions(thread)) &&
        !pending.resolving
      ) {
        const answers = request.questions.map((question) => [recommendedQuestionAnswer(question)])
        try {
          await this.host.units['questions'].resolvePendingQuestion(
            pending,
            'answered',
            answers,
            () => driver.replyToQuestion(projectPath, request.sessionId, request.requestId, answers)
          )
        } catch (error) {
          // One question the harness can no longer accept must never fail the
          // whole pending-question list: settle it when it is simply gone, and
          // otherwise keep the card and let the next poll retry.
          if (
            !(await this.reconcileUnanswerableQuestion(pending, 'answered', answers, error, driver))
          ) {
            Logger.error('Provider question auto-answer failed:', error)
          }
        }
      }
      // A recovered question is offered to the orchestrator exactly like a live
      // one: a run that was already blocked when the thread was opened is still
      // work the parent can settle.
      this.host.notifyDelegatedQuestion(pending)
    }
    return (
      [...this.host.pendingQuestions.values()]
        .map((pending) => pending.request)
        .filter((request) => request.projectId === projectId && request.threadId === threadId)
        .sort((left, right) => left.createdAt - right.createdAt)
        // A thread the app dispatched on someone's behalf never raises its own
        // card: the request belongs to the conversation that asked for the work,
        // which draws the same card there under the thread's own badge. Showing it
        // here as well would put one decision in front of the user twice, on a row
        // they never started by hand. The request stays registered either way, so
        // the parent's card and any programmatic answer still settle the one
        // request the driver is blocked on.
        .filter(() => !thread.dispatchOrigin?.initiatorThreadId)
    )
  }

  /**
   * Persist the draft progress of one pending question card.
   *
   * A draft save is best-effort, so it must never surface as a failure: clicking
   * an option, navigating between questions, the custom-answer debounce, and the
   * card's own unmount flush all race with the request being answered, dismissed,
   * auto-answered, or retired with its session. When the request is already gone
   * this answers `null`, which tells the renderer to close the stale card instead
   * of reporting an error for a card nobody can answer any more.
   */
  async updateQuestion(
    projectId: string,
    threadId: string,
    requestId: string,
    questionIndex: number,
    answers: string[],
    nextQuestionIndex?: number
  ): Promise<PendingAgentQuestionRequest | null> {
    this.host.units['messages'].touchUserActivity()
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    requestId = validateEntityId(requestId, 'Question request ID', 256)
    const pending = this.host.units['questions'].pendingQuestionForThread(
      projectId,
      threadId,
      requestId
    )
    if (!pending) {
      Logger.dev(`Ignoring progress update for settled question request: ${requestId}`)
      return null
    }
    assertQuestionIndex(questionIndex, pending.request.questions.length)
    if (!Array.isArray(answers)) {
      throw new TypeError('Question answers must be an array')
    }
    if (nextQuestionIndex !== undefined) {
      assertQuestionIndex(nextQuestionIndex, pending.request.questions.length)
    }

    const question = pending.request.questions[questionIndex]
    const safeAnswers = answers.map((answer) =>
      validateBoundedString(answer, `Question answer ${questionIndex + 1}`, 1, 10_000)
    )
    if (!question?.multiple && safeAnswers.length > 1) {
      throw new TypeError(`Question answer ${questionIndex + 1} allows exactly one selection`)
    }

    // A resolution is already in flight (the user's own answer, a dismissal, or
    // the inactivity timer), so the decision is captured and this late save only
    // has to report the state the main process still holds. It must not rewrite
    // the request: a resolution that fails is restored and its card stays up, and
    // the card's own selection must survive that.
    if (pending.resolving) return structuredClone(pending.request)

    pending.request.answers = pending.request.answers.map((answer, index) =>
      index === questionIndex ? safeAnswers : answer
    )
    if (!pending.request.interactedQuestionIndexes.includes(questionIndex)) {
      pending.request.interactedQuestionIndexes = [
        ...pending.request.interactedQuestionIndexes,
        questionIndex
      ]
    }
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = undefined
    }
    pending.request.expiresAt = undefined

    if (nextQuestionIndex !== undefined) {
      pending.request.activeQuestionIndex = nextQuestionIndex
      if (!pending.request.interactedQuestionIndexes.includes(nextQuestionIndex)) {
        pending.request.expiresAt = Date.now() + pending.timeoutMs
        this.host.units['questions'].schedulePendingQuestion(pending)
      }
    } else if (pending.request.questions.some(isSecretQuestion)) {
      // A secret card the user is filling in stays paused, and re-scheduling is
      // what holds that pause (and what gives the card a full window back once
      // the user stops interacting). Without it a cleared deadline would sit
      // there until the next unrelated activity turned it into a fresh
      // countdown, under a card that still says it is paused.
      this.host.units['questions'].schedulePendingQuestion(pending)
    }
    return structuredClone(pending.request)
  }

  /**
   * Persist the draft progress of one secret card entry.
   *
   * A multi-secret card is filled over minutes, and the user routinely leaves
   * the thread between two of them: the values typed so far, the reuse note on
   * each entry and the entry they were looking at belong to the request, not to
   * the mounted card, so they survive the card unmounting and are handed back
   * when it mounts again. The draft never reaches `answers`, so it can never
   * travel to a provider, the transcript, or a durable record, and it is dropped
   * with the request the moment it settles.
   *
   * Saving is also the interaction that holds the countdown, exactly as a
   * question draft does: a value must never be cut off mid-paste.
   */
  async updateSecretDraft(
    projectId: string,
    threadId: string,
    requestId: string,
    questionIndex: number,
    draft: AgentSecretDraft,
    nextQuestionIndex?: number
  ): Promise<PendingAgentQuestionRequest | null> {
    this.host.units['messages'].touchUserActivity()
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    requestId = validateEntityId(requestId, 'Question request ID', 256)
    const pending = this.host.units['questions'].pendingQuestionForThread(
      projectId,
      threadId,
      requestId
    )
    if (!pending) {
      Logger.dev(`Ignoring secret draft for settled question request: ${requestId}`)
      return null
    }
    assertQuestionIndex(questionIndex, pending.request.questions.length)
    if (nextQuestionIndex !== undefined) {
      assertQuestionIndex(nextQuestionIndex, pending.request.questions.length)
    }
    if (!pending.request.questions.some(isSecretQuestion)) {
      throw new TypeError('This request is not a secret request')
    }
    if (typeof draft !== 'object' || draft === null || Array.isArray(draft)) {
      throw new TypeError('Secret draft must be an object')
    }
    const alternativeMode = draft.alternativeMode === true
    // A secret is sent exactly as the user typed or pasted it: a token may carry
    // leading or trailing whitespace that is part of the value, so the draft is
    // never trimmed here.
    const draftString = (value: unknown, label: string): string => {
      if (value === undefined) return ''
      if (typeof value !== 'string' || value.length > 20_000 || value.includes('\0')) {
        throw new TypeError(`${label} must be a string of at most 20000 characters`)
      }
      return value
    }
    // Only the branch on screen is kept: an entry answered with a value never
    // carries a stale instruction, and one answered by an instruction never
    // carries a value, so clearing either field in the card clears it here too.
    const value = alternativeMode
      ? ''
      : draftString(draft.value, `Secret value ${questionIndex + 1}`)
    const alternative = alternativeMode
      ? draftString(draft.alternative, `Alternative instruction ${questionIndex + 1}`)
      : ''
    // A resolution is already in flight; the draft is not accepted and the card
    // is told the state the main process still holds instead of an error.
    if (pending.resolving) return structuredClone(pending.request)

    const drafts = (pending.request.secretDrafts ?? []).slice()
    while (drafts.length < pending.request.questions.length) drafts.push({})
    drafts[questionIndex] = {
      ...(value ? { value } : {}),
      ...(alternative ? { alternative } : {}),
      ...(alternativeMode ? { alternativeMode: true } : {})
    }
    pending.request.secretDrafts = drafts
    // The entry on screen is part of the draft: coming back to the card returns
    // to the secret the user was working on rather than the first one.
    pending.request.activeQuestionIndex = nextQuestionIndex ?? questionIndex
    if (!pending.request.interactedQuestionIndexes.includes(questionIndex)) {
      pending.request.interactedQuestionIndexes = [
        ...pending.request.interactedQuestionIndexes,
        questionIndex
      ]
    }
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = undefined
    }
    pending.request.expiresAt = undefined
    this.host.units['questions'].schedulePendingQuestion(pending)
    return structuredClone(pending.request)
  }

  async handleQuestionAsked(
    driverId: string,
    event: Extract<AgentEvent, { type: 'question.asked' }>
  ): Promise<void> {
    const session = this.host.sessionRegistry.get(event.sessionId)
    if (!session || event.questions.length === 0 || !event.requestId) return
    const pending = this.host.registerPendingQuestion(
      driverId,
      session.projectId,
      session.threadId,
      session.projectPath,
      {
        requestId: event.requestId,
        sessionId: event.sessionId,
        questions: event.questions,
        tool: event.tool
      },
      DEFAULT_QUESTION_TIMEOUT_MS
    )
    const thread = await this.host.threadManager.getThread(session.projectId, session.threadId)
    if (
      !event.questions.some(
        (question) => isBrainstormDocumentQuestion(question.prompt) || isSecretQuestion(question)
      ) &&
      (await this.host.units['runtime-workflows'].achievementOwnsDecisions(thread ?? null))
    ) {
      const driver = this.host.units['turns-dispatch'].driverForRuntime(driverId, session.accountId)
      if (!driver) return
      const answers = event.questions.map((question) => [recommendedQuestionAnswer(question)])
      try {
        await this.host.units['questions'].resolvePendingQuestion(
          pending,
          'answered',
          answers,
          () =>
            driver.replyToQuestion(session.projectPath, event.sessionId, event.requestId, answers)
        )
      } catch (error) {
        if (
          !(await this.reconcileUnanswerableQuestion(pending, 'answered', answers, error, driver))
        ) {
          throw error
        }
      }
      return
    }
    const timeoutMs = (await this.host.storage.getConfig()).questionTimeoutMs
    if (this.host.pendingQuestions.get(event.requestId) !== pending) return
    pending.timeoutMs = timeoutMs
    pending.request.expiresAt = pending.request.createdAt + timeoutMs
    this.host.units['questions'].schedulePendingQuestion(pending)
    // A temporary side chat (including a global browser's agent sidebar) owns no
    // status of its own: its parent thread must not be marked as awaiting input
    // for a question the side chat asked. An artifact-generation session
    // (Brainstorm, PRD, Spec) is ephemeral for its own lifecycle but its question
    // belongs to the thread it is drafting for, so it must park the thread: the
    // interview card was invisible to the row and its notification read
    // `completed` while the card waited on the user.
    const sideChat = this.host.units['temporary-chats'].temporaryChatForSession(session.sessionId)
    if (!sideChat) {
      await this.host.threadManager.setStatus(
        session.projectId,
        session.threadId,
        'awaiting_approval',
        {
          read: false
        }
      )
    }
    this.host.broadcast(event)
    // Last, once the app's own card exists: a question raised by work an assistant
    // dispatched is settled in the conversation that started it, and this is the
    // one moment the engine knows the request is waiting.
    this.host.notifyDelegatedQuestion(pending)
  }

  /**
   * Put the question cards a release handed over back in front of this instance.
   *
   * A transfer stops the turn that asked its question, so the adopting instance
   * holds no dialog to reply into and cannot simply continue the session: that
   * resume would spend the turn working past a decision the user still owes.
   * Registering the card here is what makes the attention survive the move. The
   * answer then arrives as the continuation turn through
   * `resumeAfterInactiveQuestion`.
   *
   * Returns whether a card is now waiting, which is what tells the caller to hold
   * the automatic resume.
   */
  async adoptTransferredQuestions(
    thread: Thread,
    handed: readonly HandedOffQuestion[] | undefined,
    note?: string
  ): Promise<boolean> {
    if (!thread.sessionId || !thread.settings) return false
    const cards = (handed ?? []).filter(
      (card) =>
        card.request.projectId === thread.projectId &&
        card.request.threadId === thread.id &&
        card.request.sessionId === thread.sessionId
    )
    if (cards.length === 0) return false
    const driverId =
      thread.sessionHarnessId ??
      this.host.sessionRegistry.get(thread.sessionId)?.driverId ??
      thread.settings.harnessId ??
      DEFAULT_HARNESS
    const { projectPath } = await this.host.resolve(
      thread.projectId,
      driverId,
      thread.id,
      thread.sessionAccountId
    )
    const timeoutMs = await this.host.units['questions'].pendingQuestionTimeoutMs()
    for (const card of cards) {
      const pending = this.host.registerPendingQuestion(
        driverId,
        thread.projectId,
        thread.id,
        projectPath,
        card.request,
        timeoutMs
      )
      pending.transferred = true
      if (note) pending.transferNote = note
      pending.timeoutMs = timeoutMs
      // The card keeps the progress it had when it left: the entry the user was
      // on, what they had already answered, and the window they still had. A card
      // whose window closed during the move gets a full one back, because a
      // transfer must never consume the user's chance to answer.
      pending.request.createdAt = card.request.createdAt
      pending.request.activeQuestionIndex = card.request.activeQuestionIndex
      pending.request.answers = card.request.answers.map((answer) => [...answer])
      pending.request.interactedQuestionIndexes = [...card.request.interactedQuestionIndexes]
      const remainingMs = (card.request.expiresAt ?? 0) - Date.now()
      pending.request.expiresAt = remainingMs > 0 ? card.request.expiresAt : Date.now() + timeoutMs
      this.host.units['questions'].schedulePendingQuestion(pending)
      this.host.broadcast({
        type: 'question.asked',
        sessionId: thread.sessionId,
        requestId: pending.request.requestId,
        questions: pending.request.questions,
        ...(card.request.tool ? { tool: card.request.tool } : {})
      })
      this.host.notifyDelegatedQuestion(pending)
    }
    // The row is what every rail, tray count and notification reads, so the
    // thread reports the attention it is really waiting on.
    await this.host.threadManager.setStatus(thread.projectId, thread.id, 'awaiting_approval', {
      read: false
    })
    return true
  }

  /**
   * Whether the capability can actually answer a question right now.
   *
   * Only the memory gate needs this. That gate decides whether the deterministic
   * pattern list is what judges durability, and widening it while the capability
   * cannot answer would send turns the patterns rejected to the cheap-model chain
   * instead, spending more than the code did before TypeSafe existed. A missing
   * key and an open breaker therefore both read as "cannot answer".
   */
  async typesafeCanAnswer(): Promise<boolean> {
    const capabilities = this.host.state.typesafeDecision
    if (!capabilities) return false
    const now = Date.now()
    const cached = this.host.state.typesafeAnswerable
    if (cached && now - cached.checkedAt < ChatEngine.TYPESAFE_ANSWERABLE_TTL_MS) {
      return cached.value
    }
    let value = false
    try {
      const status = await capabilities.getStatus()
      // `unverified` is the ordinary state before the first call has succeeded,
      // so it counts: a key is present and nothing has failed yet.
      value =
        status.hasKey && (status.availability === 'ready' || status.availability === 'unverified')
    } catch (error) {
      Logger.dev('TypeSafe availability could not be read:', error)
    }
    this.host.state.typesafeAnswerable = { value, checkedAt: now }
    return value
  }
}
