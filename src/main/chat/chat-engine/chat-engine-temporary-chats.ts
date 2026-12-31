import { BrowserWindow } from 'electron'
import { Logger } from '../../system/logger'
import { sendToRenderer } from '../../ipc/renderer-delivery'
import { remapCopiedMessages } from '../../../lib/engines/thread-manager'
import type { IsolatedSessionHandle } from '../../drivers/isolated-session'
import { supportsIsolatedSessions } from '../../drivers/isolated-session'
import { DEFAULT_HARNESS } from '../../../lib/harness-default'
import { notifyTemporaryChat } from '../thread-events'
import {
  currentHarnessVersion,
  episodeFromPieces,
  tokenUsageAttribution
} from '../token-usage-attribution'
import { leanAgentNameForMode } from '../../opencode/opencode-agent-definitions'
import {
  validateBoundedString,
  validateEntityId,
  validateThreadSettings
} from '../../ipc/ipc-validation'
import type { SendPromptOptions, SteerPromptOptions } from '../../drivers/driver.interface'
import { isContinuationRelayPrompt } from '../../../lib/pending-request'
import type {
  AgentMessage,
  AgentPart,
  PromptAttachment,
  PromptReference,
  Thread,
  ThreadSettings
} from '../../../lib/types'
import { ASSISTANT_SPACE_ID, MAX_PROMPT_ATTACHMENTS } from '../../../lib/types'
import { modelKey } from '../../../lib/model-keys'
import { deriveTitleFromText } from '../title-generator'
import { GLOBAL_BROWSER_PROJECT_ID } from '../../../lib/ipc/browser'
import { messageId as createMessageId } from '../../../lib/id'
import type { TemporaryChatDisplayRecord, TemporaryChatSession } from './chat-engine-types'
import { TemporaryChatCancelledError, rawErrorDetail } from './chat-engine-errors'
import { mergeHeldSteerPayload } from './chat-engine-held-steer-merge'
import { presentableMessages, stampHarnessId } from './chat-engine-message-merge'
import {
  formatHistoryRecap,
  formatTemporaryReferenceContext,
  textForMessage
} from './chat-engine-message-text'
import { assertHarnessRequestCapabilities, traceLeanAgent } from './chat-engine-constants'
import { TEMPORARY_CHAT_ALLOWED_TOOLS, TEMPORARY_CHAT_SYSTEM_PROMPT } from './chat-engine-prompts'
import { validatePromptReferences } from './chat-engine-pure'
import { estimateTextTokens } from '../../../lib/prompt-budget'
import type { UtilityTurnBudgetContext } from '../../utilities/utility-orchestration-service'
import { ChatEngine } from '../chat-engine'

/** ChatEngine temporary-chats: one concern, moved verbatim from the composition root. */
export class ChatEngineTemporaryChats {
  constructor(private readonly host: ChatEngine) {}

  /**
   * Delete history around a message inside a temporary side chat. The isolated
   * harness session still holds the removed span in its native transcript, so
   * it is destroyed and a replacement session is created lazily by the next
   * send   which replays the kept conversation as its hidden context. The kept
   * messages are promoted into the display overlay so a reload can never
   * resurrect the deleted span.
   */
  async deleteTemporaryMessages(
    projectId: string,
    threadId: string,
    temporaryChatId: string,
    messageId: string,
    mode: 'down' | 'single' | 'up'
  ): Promise<AgentMessage[]> {
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    temporaryChatId = validateEntityId(temporaryChatId, 'Temporary chat ID', 256)
    messageId = validateEntityId(messageId, 'Message ID', 256)
    const temporary = this.host.state.temporaryChats.get(temporaryChatId)
    if (!temporary) throw new Error(`Temporary chat not found: ${temporaryChatId}`)
    if (temporary.projectId !== projectId || temporary.threadId !== threadId) {
      throw new Error('Temporary chat does not belong to this thread')
    }
    if (this.host.state.completionWaiters.has(temporary.sessionId)) {
      throw new Error('The agent is still working   wait for the turn to finish before editing.')
    }
    const conversation = await this.host.loadTemporaryConversation(temporaryChatId)
    const cutoff = conversation.findIndex((m) => m.id === messageId)
    // An id missing from the conversation was never mirrored (optimistic local
    // message)   nothing after it exists, so the conversation is kept whole.
    let kept: AgentMessage[]
    if (cutoff === -1) {
      kept = conversation
    } else if (mode === 'down') {
      kept = conversation.slice(0, cutoff)
    } else {
      // Same turn semantics as the thread mirror: a turn spans from its user
      // message to just before the next user message.
      let turnEnd = cutoff + 1
      while (turnEnd < conversation.length && conversation[turnEnd].role !== 'user') turnEnd++
      kept =
        mode === 'single'
          ? [...conversation.slice(0, cutoff), ...conversation.slice(turnEnd)]
          : conversation.slice(turnEnd)
    }
    // Working traces belong to the turn they were produced under   drop any
    // orphaned trace that would outlive its prompt.
    const removedSpanStart =
      cutoff !== -1 ? conversation[cutoff].createdAt : Number.POSITIVE_INFINITY
    kept = kept.filter(
      (message) =>
        !(message.visibility === 'working_trace' && message.createdAt >= removedSpanStart)
    )
    const pendingContext = kept.length > 0 ? formatHistoryRecap(kept) : ''
    await this.destroyTemporaryChat(temporaryChatId)
    // destroyTemporaryChat wiped the display history   rebuild it from the
    // kept conversation so the deleted span can never reappear on reload.
    this.host.state.temporaryChatDisplayMessages.set(temporaryChatId, {
      records: kept.map((message) => this.displayRecordForMessage(message)),
      ...(pendingContext ? { pendingContext } : {})
    })
    return presentableMessages(kept)
  }

  /**
   * The harness and account a temporary chat binds for these settings.
   *
   * Creation and every later turn must answer this the same way, because a
   * session cannot change harness or account once it has spoken: a fallback
   * harness (`''` means the app default) and an account the registry resolves
   * on our behalf are exactly what creation stored, so a guard that re-derived
   * them from the raw settings rejected its own binding and no message could
   * ever be sent.
   */
  private async boundIdentity(
    settings: ThreadSettings
  ): Promise<{ driverId: string; accountId: string }> {
    const driverId = settings.harnessId || DEFAULT_HARNESS
    const accountId = (
      await this.host.state.accountRegistry.resolveForProvider(
        driverId,
        settings.providerId,
        settings.accountId
      )
    ).id
    return { driverId, accountId }
  }

  /** Whether the bound session still runs on the identity these settings name. */
  private async identityMatches(
    temporary: TemporaryChatSession,
    settings: ThreadSettings
  ): Promise<boolean> {
    const bound = await this.boundIdentity(settings)
    return temporary.driverId === bound.driverId && temporary.accountId === bound.accountId
  }

  /**
   * Retire a side chat's session so the next turn binds the model, harness or
   * account the user just picked.
   *
   * A session cannot change identity in place, exactly as a thread's cannot, and
   * that must never trap the user on a model that expired mid-chat. The
   * conversation so far is kept as the display history and handed to the
   * replacement session as its hidden context, the same recap a history edit
   * already produces.
   */
  private async retireForRebind(temporary: TemporaryChatSession): Promise<void> {
    const conversation = await this.host
      .loadTemporaryConversation(temporary.id)
      .catch(() => [] as AgentMessage[])
    const pendingContext = conversation.length > 0 ? formatHistoryRecap(conversation) : ''
    await this.destroyTemporaryChat(temporary.id)
    if (conversation.length === 0 && !pendingContext) return
    this.host.state.temporaryChatDisplayMessages.set(temporary.id, {
      records: conversation.map((message) => this.displayRecordForMessage(message)),
      ...(pendingContext ? { pendingContext } : {})
    })
  }

  async sendTemporaryPrompt(
    projectId: string,
    threadId: string,
    temporaryChatId: string,
    settings: ThreadSettings,
    text: string,
    attachments: PromptAttachment[],
    references?: PromptReference[],
    initialContext?: string,
    userMessageId?: string,
    displayText?: string
  ): Promise<AgentMessage | undefined> {
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    temporaryChatId = validateEntityId(temporaryChatId, 'Temporary chat ID', 256)
    settings = validateThreadSettings(settings)
    text = validateBoundedString(text, 'Prompt', 0, 200_000)
    const validatedReferences = validatePromptReferences(references)
    const safeDisplayText = displayText
      ? validateBoundedString(displayText, 'Display text', 1, 200_000)
      : text
    // The renderer optimistically commits the user message under this ID; using
    // it keeps the mirror reconcile 1:1 with the optimistic message instead of
    // duplicating it.
    const outboundUserMessageId = userMessageId
      ? validateBoundedString(userMessageId, 'User message ID', 1, 128)
      : createMessageId()
    this.host.units['turns'].markHarnessActive(projectId)
    // A global-browser tab has no project folder; make sure its reserved scope
    // exists before the ownership and working-directory lookups below need it.
    await this.host.units['misc'].ensureGlobalBrowserScope(projectId)
    if (!Array.isArray(attachments)) {
      throw new TypeError('Temporary chat attachments must be an array')
    }
    if (attachments.length > MAX_PROMPT_ATTACHMENTS) {
      throw new TypeError(`Attach at most ${MAX_PROMPT_ATTACHMENTS} files per message`)
    }
    let validatedAttachments = attachments.map((attachment) => {
      const url = validateBoundedString(attachment.url, 'Attachment URL', 1, 20_000)
      const mime = validateBoundedString(attachment.mime, 'Attachment MIME', 1, 512)
      return {
        mime,
        url,
        ...(attachment.filename
          ? { filename: validateBoundedString(attachment.filename, 'Attachment filename', 1, 1024) }
          : {})
      }
    })
    // A retried temporary-chat turn re-sends the request's files, and they can
    // be gone from disk by then; the relay drops what it cannot materialize.
    if (isContinuationRelayPrompt(text)) {
      validatedAttachments = await this.host.units['runtime-workflows'].relayAttachments(
        projectId,
        threadId,
        validatedAttachments
      )
    }
    const referenceBlock = formatTemporaryReferenceContext(validatedReferences)
    // The message may be nothing but its payload (a commented passage, a file),
    // exactly as a thread allows, but it can never be nothing at all.
    if (!text && !referenceBlock && validatedAttachments.length === 0) {
      throw new TypeError('A temporary chat message needs text, an attachment, or a comment')
    }
    let context = initialContext
      ? validateBoundedString(initialContext, 'Temporary chat context', 1, 100_000)
      : ''

    let temporary = this.host.state.temporaryChats.get(temporaryChatId)
    // Switching model, harness or account mid-chat is allowed exactly as it is in
    // a thread, and it becomes a different session behind the same conversation.
    // A pick that crossed harnesses used to be refused after the first message,
    // which trapped the user on a model whose session had just run out.
    if (temporary && !(await this.identityMatches(temporary, settings))) {
      await this.retireForRebind(temporary)
      temporary = undefined
    }
    // One turn at a time per side chat. A second send into a session that is
    // already running would register a second completion waiter over the first
    // one, orphaning the first turn's reply forever (the renderer reports that
    // as `reply was never sent`). The renderer queues while busy, so reaching
    // this is a caller that bypassed that queue, and it is told to steer
    // instead of being allowed to wedge the session.
    if (temporary && this.host.state.completionWaiters.has(temporary.sessionId)) {
      throw new Error(
        'This quick chat is still answering. Wait for the turn to finish, or send the message as a steer.'
      )
    }
    if (!temporary) {
      const thread = await this.host.threadManager.getThread(projectId, threadId)
      if (!thread) throw new Error(`Thread not found: ${threadId}`)
      if (!context) {
        // A history deletion destroyed the previous session   its kept
        // conversation is the context for the replacement session, not the
        // parent thread's mirror. Consumed once, then back to the default.
        const pendingRecap =
          this.host.state.temporaryChatDisplayMessages.get(temporaryChatId)?.pendingContext
        if (pendingRecap) {
          context = pendingRecap
          const history = this.host.state.temporaryChatDisplayMessages.get(temporaryChatId)
          this.host.state.temporaryChatDisplayMessages.set(temporaryChatId, {
            records: history?.records ?? []
          })
        } else {
          context = formatHistoryRecap(await this.host.loadMessages(projectId, threadId))
        }
      }
      const { driverId, accountId } = await this.boundIdentity(settings)
      const { driver, projectPath } = await this.host.resolve(
        projectId,
        driverId,
        threadId,
        accountId
      )
      // A harness with a prepared utility runtime gets its own per-session
      // turn transport from that pipeline (OpenCode's turn server carries the
      // gateway overlay), so a side chat started on a separate isolated server
      // would run without the gateway the turn is otherwise given.
      const isolated =
        typeof driver.prepareUtilityRuntime !== 'function' && supportsIsolatedSessions(driver)
          ? await driver.createIsolatedSession(projectPath, 'Temporary read-only chat')
          : undefined
      const sessionId =
        isolated?.sessionId ?? (await driver.createSession(projectPath, 'Temporary read-only chat'))
      const expiresAt = Date.now() + ChatEngine.TEMPORARY_CHAT_INACTIVITY_MS
      temporary = {
        id: temporaryChatId,
        kind: 'chat',
        projectId,
        threadId,
        projectPath,
        driverId,
        accountId,
        providerId: settings.providerId,
        sessionId,
        isolated,
        contextApplied: false,
        inactivityMs: ChatEngine.TEMPORARY_CHAT_INACTIVITY_MS,
        expiresAt,
        expiryTimer: setTimeout(
          () => void this.expireTemporaryChat(temporaryChatId),
          ChatEngine.TEMPORARY_CHAT_INACTIVITY_MS
        )
      }
      this.host.state.temporaryChats.set(temporaryChatId, temporary)
      this.host.registerSession(
        sessionId,
        projectId,
        threadId,
        projectPath,
        'auto_review',
        driverId,
        undefined,
        true
      )
      const registered = this.host.sessionRegistry.get(sessionId)
      if (registered) registered.accountId = accountId
    }
    if (temporary.projectId !== projectId || temporary.threadId !== threadId) {
      throw new Error('Temporary chat does not belong to this thread')
    }
    this.refreshTemporaryChatExpiry(temporary)
    this.host.broadcast({
      type: 'temporary-chat.started',
      sessionId: temporary.sessionId,
      temporaryChatId: temporary.id,
      projectId: temporary.projectId
    })

    const driver = this.host.units['turns-dispatch'].driverForRuntime(
      temporary.driverId,
      temporary.accountId
    )
    if (!driver) throw new Error(`Unknown harness: ${temporary.driverId}`)
    assertHarnessRequestCapabilities(driver, validatedAttachments, 'auto_review')
    const promptText = referenceBlock
      ? text
        ? `${referenceBlock}\n\nUser request:\n${text}`
        : referenceBlock
      : text
    const temporarySettings: ThreadSettings = {
      ...settings,
      permissionLevel: 'auto_review'
    }
    const completion = this.host.units['turns-sessions'].waitForSessionCompletion(
      temporary.sessionId,
      null,
      'Temporary chat'
    )
    let preparedGatewayId: string | undefined
    try {
      const ownerThread = await this.host.threadManager.getThread(projectId, threadId)
      const memoryContext = {
        projectId,
        threadId,
        modelKey: modelKey(settings.harnessId, settings.providerId, settings.modelId),
        assistantId: ownerThread?.assistantId,
        scopeBucketId: ownerThread?.scopeBucketId
      }
      const memoryPrompt = await this.host.state.memoryService.formatCurrent(
        memoryContext.projectId,
        memoryContext.threadId,
        memoryContext.modelKey,
        memoryContext.assistantId,
        memoryContext.scopeBucketId
      )
      const memoryReminder = await this.host.state.memoryService.reminderCurrent(
        memoryContext.projectId,
        memoryContext.threadId,
        memoryContext.modelKey,
        memoryContext.assistantId,
        memoryContext.scopeBucketId
      )
      const baseSystemPrompt = [
        memoryPrompt,
        TEMPORARY_CHAT_SYSTEM_PROMPT,
        temporary.contextApplied && context
          ? ''
          : context
            ? `Parent conversation context (hidden from the temporary chat UI):\n${context}`
            : '',
        memoryReminder
      ]
        .filter(Boolean)
        .join('\n\n')
      const userMessageId = outboundUserMessageId
      const utilityBudgetContext: UtilityTurnBudgetContext = {
        selectedModelInputTokens: this.host.units['runtime-agents'].selectedModelInputBudget(
          temporarySettings.providerId,
          temporarySettings.modelId,
          projectId
        ),
        composedTurnTokens: estimateTextTokens(baseSystemPrompt) + estimateTextTokens(promptText),
        parentTurnId: userMessageId
      }
      // A temporary chat is a real turn of the app, so it runs the same turn
      // utility pipeline as every other turn. Skipping it left the gateway
      // tools the harness advertises for this session unarmed and every
      // cio_* call answered "not armed for this turn".
      const utilityInstructions = await this.host.units['utilities'].prepareTurnUtilities(
        driver,
        projectId,
        threadId,
        temporary.sessionId,
        temporary.projectPath,
        temporarySettings,
        utilityBudgetContext,
        ownerThread?.title ?? 'Temporary chat',
        ownerThread?.scopeBucketId
      )
      preparedGatewayId = this.host.state.utilityTurns.get(temporary.sessionId)?.gateway.id
      const systemPrompt = [baseSystemPrompt, utilityInstructions].filter(Boolean).join('\n\n')
      // Presentation-safe record BEFORE the prompt leaves the process   the
      // same ordering guarantee `persistOutboundMessage` gives threads, so the
      // harness echo can never be the display source of truth.
      this.recordTemporaryDisplayMessage(
        temporary.id,
        temporary.sessionId,
        userMessageId,
        safeDisplayText,
        validatedAttachments,
        validatedReferences,
        promptText
      )
      const request: SendPromptOptions = {
        sessionId: temporary.sessionId,
        settings: temporarySettings,
        text: promptText,
        attachments: validatedAttachments,
        systemPrompt,
        allowedTools: TEMPORARY_CHAT_ALLOWED_TOOLS,
        readOnly: true,
        agent: leanAgentNameForMode('ephemeral'),
        userMessageId
      }
      traceLeanAgent('ephemeral', temporary.sessionId, temporary.driverId)
      const outboundIds =
        this.host.state.outboundMessageIdsBySession.get(temporary.sessionId) ?? new Set<string>()
      outboundIds.add(userMessageId)
      this.host.state.outboundMessageIdsBySession.set(temporary.sessionId, outboundIds)
      tokenUsageAttribution.recordPromptAttribution(
        episodeFromPieces({
          key: `eph:${temporary.sessionId}`,
          mode: 'ephemeral',
          driverId: temporary.driverId,
          pieces: [
            { title: 'System prompt', content: systemPrompt },
            { title: 'User text', content: promptText }
          ]
        })
      )
      if (temporary.isolated && supportsIsolatedSessions(driver)) {
        await driver.sendPrompt(temporary.projectPath, request, temporary.isolated)
      } else {
        await driver.sendPrompt(temporary.projectPath, request)
      }
      // Snapshot the selection this turn was dispatched with. Temporary
      // sessions are reused across turns, so this must happen on every send
      // completion-time attribution then reads what the turn ran with, never
      // the composer's mid-turn changes.
      this.host.state.sessionModelIds.set(temporary.sessionId, {
        providerId: settings.providerId,
        modelId: settings.modelId,
        thinkingLevel: settings.thinkingLevel ?? undefined
      })
      temporary.contextApplied = true
      await completion
      const messages =
        temporary.isolated && supportsIsolatedSessions(driver)
          ? await driver.loadMessages(
              temporary.projectPath,
              temporary.sessionId,
              temporary.isolated
            )
          : await driver.loadMessages(temporary.projectPath, temporary.sessionId)
      const response = [...messages].reverse().find((message) => message.role === 'assistant')
      if (!response) throw new Error('The temporary chat returned no response')
      if (response.error) throw new Error(response.error)
      tokenUsageAttribution.recordTurnTotals({
        key: `eph:${temporary.sessionId}`,
        agent: leanAgentNameForMode('ephemeral'),
        driverId: temporary.driverId,
        harnessVersion: currentHarnessVersion(),
        providerId: response.providerId ?? settings.providerId ?? null,
        modelId: response.modelId ?? settings.modelId ?? null,
        reportedInputTokens: response.normalizedUsage?.uncachedInput ?? null,
        reportedTotalTokens: response.normalizedUsage?.rawTotal ?? null
      })
      // A temporary chat is disposable, so its turn never reaches the durable
      // ledger through the normal finalization path. Record it here.
      this.host.units['messages-write'].recordEphemeralTurnUsage({
        projectId,
        threadId,
        sessionId: temporary.sessionId,
        callId: response.id,
        message: response
      })
      this.refreshTemporaryChatExpiry(temporary)
      await this.notifyTemporaryChatCompletion(projectId, threadId, temporary.id, 'completed')
      return response
    } catch (error) {
      this.host.units['runtime-connectivity'].clearCompletionWaiter(temporary.sessionId)
      if (
        error instanceof TemporaryChatCancelledError ||
        !this.host.state.temporaryChats.has(temporary.id)
      ) {
        // Expected teardown while the turn was in flight   settle quietly so
        // the renderer and the IPC layer never see an exception.
        Logger.dev('Temporary chat turn cancelled before completion:', error)
        return undefined
      }
      await this.notifyTemporaryChatCompletion(
        projectId,
        threadId,
        temporary.id,
        'error',
        rawErrorDetail(error)
      )
      throw error
    } finally {
      // A temporary session is ephemeral, so onSessionIdle never cleans its
      // turn utility runtime. Match the exact turn this send prepared so a turn
      // that started meanwhile can never be torn down by this cleanup.
      if (preparedGatewayId !== undefined) {
        await this.host.units['utilities'].cleanupTurnUtilities(
          temporary.sessionId,
          preparedGatewayId
        )
      }
    }
  }

  /**
   * Deliver a queued message into the live temporary chat session as an
   * intervention, without starting a new turn   the counterpart of the main
   * thread's `steerPrompt` for quick chats. The session must still be running
   * (`working`); otherwise the message is rejected so the renderer restores it
   * to its queue. Mirrors `sendTemporaryPrompt` for validation, selection
   * formatting, and read-only session semantics.
   */
  async steerTemporaryPrompt(
    projectId: string,
    threadId: string,
    temporaryChatId: string,
    settings: ThreadSettings,
    text: string,
    attachments: PromptAttachment[],
    references?: PromptReference[],
    userMessageId?: string,
    displayText?: string
  ): Promise<void> {
    this.host.units['messages'].touchUserActivity()
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    temporaryChatId = validateEntityId(temporaryChatId, 'Temporary chat ID', 256)
    settings = validateThreadSettings(settings)
    text = validateBoundedString(text, 'Prompt', 0, 200_000)
    const validatedReferences = validatePromptReferences(references)
    let safeDisplayText = displayText
      ? validateBoundedString(displayText, 'Display text', 1, 200_000)
      : text
    if (!Array.isArray(attachments)) {
      throw new TypeError('Temporary chat attachments must be an array')
    }
    if (attachments.length > MAX_PROMPT_ATTACHMENTS) {
      throw new TypeError(`Attach at most ${MAX_PROMPT_ATTACHMENTS} files per message`)
    }
    const validatedAttachments: PromptAttachment[] = attachments.map((attachment) => {
      const url = validateBoundedString(attachment.url, 'Attachment URL', 1, 20_000)
      const mime = validateBoundedString(attachment.mime, 'Attachment MIME', 1, 512)
      return {
        mime,
        url,
        ...(attachment.filename
          ? { filename: validateBoundedString(attachment.filename, 'Attachment filename', 1, 1024) }
          : {})
      }
    })

    const temporary = this.host.state.temporaryChats.get(temporaryChatId)
    if (!temporary || temporary.kind !== 'chat') {
      throw new Error('The temporary chat session is no longer active')
    }
    if (temporary.projectId !== projectId || temporary.threadId !== threadId) {
      throw new Error('Temporary chat does not belong to this thread')
    }
    if (!(await this.identityMatches(temporary, settings))) {
      // The user picked another model, harness or account while this turn was
      // running. That session cannot take the message, so the side chat rebinds
      // and the message arrives as the first turn of the new session instead of
      // being refused: a side chat is a conversation, not a session.
      await this.retireForRebind(temporary)
      await this.sendTemporaryPrompt(
        projectId,
        threadId,
        temporaryChatId,
        settings,
        text,
        validatedAttachments,
        validatedReferences,
        undefined,
        userMessageId,
        safeDisplayText
      )
      return
    }
    if (this.host.sessionStatuses.get(temporary.sessionId)?.state !== 'working') {
      throw new Error('The quick chat turn finished before the steer message could be delivered')
    }
    this.refreshTemporaryChatExpiry(temporary)
    const steerUserMessageId = userMessageId
      ? validateBoundedString(userMessageId, 'User message ID', 1, 128)
      : createMessageId()

    const driver = this.host.units['turns-dispatch'].driverForRuntime(
      temporary.driverId,
      temporary.accountId
    )
    if (!driver) throw new Error(`Unknown harness: ${temporary.driverId}`)
    if (driver.capabilities?.steering !== true || !driver.steerPrompt) {
      throw new Error(`${driver.name} does not expose native active-turn steering`)
    }
    assertHarnessRequestCapabilities(driver, validatedAttachments, 'auto_review')
    const referenceBlock = formatTemporaryReferenceContext(validatedReferences)
    // Same rule as a fresh turn: a commented passage or a file is a steer even
    // with no text typed, but nothing at all is not.
    if (!text && !referenceBlock && validatedAttachments.length === 0) {
      throw new TypeError('A temporary chat message needs text, an attachment, or a comment')
    }
    // An earlier steer still held for its undo window never reached the
    // harness either: fold it into this message so both rows settle as one
    // steer instead of the last one quietly replacing the first. This runs
    // only after the steer is known to be deliverable, so a refused steer never
    // costs the words still waiting in an earlier one.
    const heldPayload = await this.host.units['turns-steer'].takeHeldSteerForMerge(
      temporary.sessionId,
      { projectId, conversationId: temporaryChatId, kind: 'temporary' }
    )
    if (heldPayload) {
      const merged = mergeHeldSteerPayload(heldPayload, {
        text: safeDisplayText,
        promptText: text,
        attachments: validatedAttachments,
        promptReferences: validatedReferences,
        projectReferences: [],
        taskReferences: []
      })
      safeDisplayText = merged.text
      text = merged.promptText ?? merged.text
      validatedAttachments.splice(0, validatedAttachments.length, ...merged.attachments)
      validatedReferences.splice(0, validatedReferences.length, ...merged.promptReferences)
      // The side chat has no confirmed-message reply to rewrite the bubble
      // with, so the folded text is announced directly: the surviving row says
      // both messages while the earlier one is already removed.
      this.host.broadcast({
        type: 'steer.merged',
        sessionId: temporary.sessionId,
        userMessageId: steerUserMessageId,
        text: safeDisplayText
      })
    }
    const promptText = referenceBlock
      ? text
        ? `${referenceBlock}\n\nUser request:\n${text}`
        : referenceBlock
      : text
    // Threads register steered outbound IDs so the live `message.part.updated`
    // echo never overwrites the display record; temporary steers skipped this.host,
    // letting the full transport prompt ghost into the conversation.
    const outboundIds =
      this.host.state.outboundMessageIdsBySession.get(temporary.sessionId) ?? new Set<string>()
    outboundIds.add(steerUserMessageId)
    this.host.state.outboundMessageIdsBySession.set(temporary.sessionId, outboundIds)
    this.recordTemporaryDisplayMessage(
      temporary.id,
      temporary.sessionId,
      steerUserMessageId,
      safeDisplayText,
      validatedAttachments,
      validatedReferences,
      promptText
    )
    const steerOptions = {
      sessionId: temporary.sessionId,
      text: promptText,
      attachments: validatedAttachments,
      userMessageId: steerUserMessageId
    }
    const steerTemporary = driver.steerPrompt.bind(driver) as (
      projectPath: string,
      opts: SteerPromptOptions,
      isolated?: IsolatedSessionHandle
    ) => Promise<void>
    const deliverTemporarySteer = async (): Promise<void> => {
      if (temporary.isolated && supportsIsolatedSessions(driver)) {
        await steerTemporary(temporary.projectPath, steerOptions, temporary.isolated)
      } else {
        await steerTemporary(temporary.projectPath, steerOptions)
      }
    }
    // Same undo window as thread steers: hold while a tool call is in flight.
    if (this.host.units['utilities-tools'].hasInFlightTool(temporary.sessionId)) {
      const temporaryChatId = temporary.id
      this.host.units['turns-steer'].trackHeldSteer(temporary.sessionId, {
        projectId,
        conversationId: temporaryChatId,
        userMessageId: steerUserMessageId,
        kind: 'temporary',
        payload: {
          text: safeDisplayText,
          promptText: text,
          attachments: validatedAttachments,
          promptReferences: validatedReferences,
          projectReferences: [],
          taskReferences: []
        },
        deliverMidTurn: deliverTemporarySteer,
        deliverAfterTurn: async () => {
          // The turn ended while the steer was held   send as the next turn.
          await this.host.sendTemporaryPrompt(
            projectId,
            threadId,
            temporaryChatId,
            settings,
            text,
            validatedAttachments,
            validatedReferences,
            undefined,
            steerUserMessageId,
            safeDisplayText
          )
        },
        discard: async () => {
          // Drop the display record and outbound registration   the harness
          // never received the steer.
          const history = this.host.state.temporaryChatDisplayMessages.get(temporaryChatId)
          if (history) {
            this.host.state.temporaryChatDisplayMessages.set(temporaryChatId, {
              records: history.records.filter((entry) => entry.message.id !== steerUserMessageId)
            })
          }
          const outboundIds =
            this.host.state.outboundMessageIdsBySession.get(temporary.sessionId) ??
            new Set<string>()
          outboundIds.delete(steerUserMessageId)
        }
      })
      return
    }
    await deliverTemporarySteer()
  }

  /**
   * Abort the running temporary chat turn (the user clicked the stop button).
   * The session itself stays alive so a later message can reuse it. Rejects the
   * pending completion waiter so the in-flight send settles immediately.
   */
  async abortTemporaryChat(
    projectId: string,
    threadId: string,
    temporaryChatId: string
  ): Promise<void> {
    this.host.units['messages'].touchUserActivity()
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    temporaryChatId = validateEntityId(temporaryChatId, 'Temporary chat ID', 256)
    const temporary = this.host.state.temporaryChats.get(temporaryChatId)
    if (!temporary || temporary.kind !== 'chat') return
    if (temporary.projectId !== projectId || temporary.threadId !== threadId) {
      throw new Error('Temporary chat does not belong to this thread')
    }
    if (this.host.sessionStatuses.get(temporary.sessionId)?.state !== 'working') return
    this.host.state.userAbortedSessions.add(temporary.sessionId)
    {
      const waiter = this.host.state.completionWaiters.get(temporary.sessionId)
      if (waiter) {
        this.host.units['runtime-connectivity'].clearCompletionWaiter(temporary.sessionId)
        waiter.reject(new TemporaryChatCancelledError('Temporary chat stopped by user'))
      }
    }
    const driver = this.host.units['turns-dispatch'].driverForRuntime(
      temporary.driverId,
      temporary.accountId
    )
    if (driver) {
      try {
        if (temporary.isolated && supportsIsolatedSessions(driver)) {
          await driver.abort(temporary.projectPath, temporary.sessionId, temporary.isolated)
        } else {
          await driver.abort(temporary.projectPath, temporary.sessionId)
        }
      } finally {
        this.host.sessionStatuses.set(temporary.sessionId, { state: 'idle' })
      }
    }
  }

  /**
   * Route a temporary chat completion through the parent thread's notification
   * channel so the user is told their side chat is done when they are not on
   * that thread.
   */
  async notifyTemporaryChatCompletion(
    projectId: string,
    threadId: string,
    temporaryChatId: string,
    kind: 'completed' | 'error',
    errorDetail?: string
  ): Promise<void> {
    // A global-browser agent sidebar is on screen beside the page it answers
    // about, so it never needs an out-of-view notification.
    if (projectId === GLOBAL_BROWSER_PROJECT_ID) return
    try {
      const thread = await this.host.threadManager.getThread(projectId, threadId)
      if (!thread) return
      notifyTemporaryChat(thread, temporaryChatId, kind, errorDetail)
    } catch (error) {
      Logger.dev('Temporary chat notification dispatch failed:', error)
    }
  }

  async closeTemporaryChat(temporaryChatId: string): Promise<void> {
    temporaryChatId = validateEntityId(temporaryChatId, 'Temporary chat ID', 256)
    await this.destroyTemporaryChat(temporaryChatId)
  }

  /**
   * Convert a temporary (quick) chat into a regular thread: a new thread is
   * created in the same project, the quick chat conversation is persisted as
   * its mirrored history, and the temporary session is closed so the user can
   * keep prompting from the new thread.
   */
  async convertTemporaryChatToThread(
    projectId: string,
    threadId: string,
    temporaryChatId: string,
    settings: ThreadSettings,
    title?: string
  ): Promise<Thread> {
    return this.promoteTemporaryChat(
      projectId,
      threadId,
      temporaryChatId,
      settings,
      title,
      'thread'
    )
  }

  /**
   * Attach a side chat to the conversation it was opened from.
   *
   * The conversation becomes a durable thread so the agent can read it back by
   * id, exactly as it reads any other attached thread, but it is a worker of
   * the thread it was opened from: `coordinatorThreadId` is what every surface
   * already reads to fold a child under its parent, so it keeps the new thread
   * out of the thread lists, out of search and out of notifications, gives its
   * view the Parent strip back to the chat, and sweeps it away when that chat is
   * deleted.
   *
   * The row is created already settled and read: it copies a conversation that
   * had finished, so it must never claim attention from its parent (a child's
   * unread state rolls up into the parent's row) and it is never a stranded
   * orchestration child waiting to be resumed.
   */
  async attachTemporaryChatToThread(
    projectId: string,
    threadId: string,
    temporaryChatId: string,
    settings: ThreadSettings,
    title?: string
  ): Promise<Thread> {
    return this.promoteTemporaryChat(
      projectId,
      threadId,
      temporaryChatId,
      settings,
      title,
      'attached'
    )
  }

  private async promoteTemporaryChat(
    projectId: string,
    threadId: string,
    temporaryChatId: string,
    settings: ThreadSettings,
    title: string | undefined,
    mode: 'thread' | 'attached'
  ): Promise<Thread> {
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    temporaryChatId = validateEntityId(temporaryChatId, 'Temporary chat ID', 256)
    const safeSettings = validateThreadSettings(settings)
    const safeTitle = title ? validateBoundedString(title, 'Thread title', 1, 240) : ''

    const temporary = this.host.state.temporaryChats.get(temporaryChatId)
    if (!temporary) {
      throw new Error('This side chat has expired   open a new one to continue the conversation')
    }
    if (temporary.projectId !== projectId || temporary.threadId !== threadId) {
      throw new Error('This side chat does not belong to the current thread')
    }

    const conversation = (await this.host.loadTemporaryConversation(temporaryChatId)).filter(
      (message) => message.role === 'user' || message.role === 'assistant'
    )
    if (conversation.length === 0) {
      throw new Error('There is nothing to continue from in this side chat')
    }

    const parent = await this.host.threadManager.getThread(projectId, threadId)
    const firstUserMessage = conversation.find((message) => message.role === 'user')
    const fallbackTitle = firstUserMessage
      ? deriveTitleFromText(textForMessage(firstUserMessage))
      : ''
    const threadTitle = safeTitle || fallbackTitle || 'Continued chat'

    /**
     * A side chat continued out of an assistant task stays inside its assistant,
     * exactly as a fork of that task does (`thread-manager-fork.ts`). Ownership
     * is all that travels: the continued conversation is a task-level thread, so
     * it is never the knowledge thread and never a run, and the task's own icon
     * and schedule override come along so the copy still reads as the same task.
     * Without the id the promoted row lands as an assistant-less thread sitting
     * outside the assistant it was continued from.
     */
    const assistantOwnership =
      projectId === ASSISTANT_SPACE_ID && parent?.assistantId !== undefined
        ? {
            assistantId: parent.assistantId,
            assistantIconType: parent.assistantIconType,
            assistantIcon: parent.assistantIcon,
            scheduleOverride: parent.scheduleOverride ?? null,
            scheduled: parent.scheduled
          }
        : {}

    const thread = await this.host.threadManager.createThread({
      projectId,
      providerId: parent?.providerId ?? DEFAULT_HARNESS,
      title: threadTitle,
      titleSource: safeTitle ? 'manual' : 'auto',
      settings: safeSettings,
      featureSlug: parent?.featureSlug,
      workingDirectory: temporary.projectPath,
      ...(mode === 'attached' ? { coordinatorThreadId: threadId } : {}),
      ...assistantOwnership
    })

    if (conversation.length > 0) {
      await this.host.threadManager.saveMessages(
        projectId,
        thread.id,
        remapCopiedMessages(conversation)
      )
    }

    await this.host.closeTemporaryChat(temporaryChatId)
    if (mode !== 'attached') return thread
    // Settled on arrival: the copy is a finished conversation, so it never holds
    // its parent's read state and never looks like a child left mid-run.
    return this.host.threadManager.setStatus(projectId, thread.id, 'completed', {
      read: true,
      notify: false,
      touchActivity: false
    })
  }

  async loadTemporaryChatMessages(temporaryChatId: string): Promise<AgentMessage[]> {
    temporaryChatId = validateEntityId(temporaryChatId, 'Temporary chat ID', 256)
    const temporary = this.host.state.temporaryChats.get(temporaryChatId)
    if (!temporary) return []
    const driver = this.host.units['turns-dispatch'].driverForRuntime(
      temporary.driverId,
      temporary.accountId
    )
    if (!driver) throw new Error(`Unknown harness: ${temporary.driverId}`)
    const messages =
      temporary.isolated && supportsIsolatedSessions(driver)
        ? await driver.loadMessages(temporary.projectPath, temporary.sessionId, temporary.isolated)
        : await driver.loadMessages(temporary.projectPath, temporary.sessionId)
    this.host.units['misc'].applyReasoningStamps(temporary.sessionId, messages)
    this.host.units['misc'].applyGenerationStamps(temporary.sessionId, messages)
    return stampHarnessId(messages, temporary.driverId)
  }

  /**
   * Commit the presentation-safe view of a temporary-chat user message   the
   * in-memory analog of the thread mirror's `persistOutboundMessage`. Must run
   * before the prompt leaves the process so the harness echo under the same ID
   * can never become the display source of truth.
   */
  recordTemporaryDisplayMessage(
    temporaryChatId: string,
    sessionId: string,
    messageId: string,
    displayText: string,
    attachments: Array<{ mime: string; url: string; filename?: string }>,
    references: PromptReference[],
    transportText?: string
  ): void {
    const fileParts = attachments.map((attachment, index): AgentPart => ({
      type: 'file',
      id: `${messageId}-file-${index}`,
      messageID: messageId,
      mime: attachment.mime,
      url: attachment.url,
      filename: attachment.filename
    }))
    const message: AgentMessage = {
      id: messageId,
      role: 'user',
      origin: 'user',
      visibility: 'conversation',
      parts: [
        {
          type: 'text',
          id: `${messageId}-text`,
          messageID: messageId,
          text: displayText
        },
        ...fileParts
      ],
      references: references.length > 0 ? references : undefined,
      createdAt: Date.now(),
      completedAt: Date.now()
    }
    const records = this.host.state.temporaryChatDisplayMessages.get(temporaryChatId)?.records ?? []
    this.host.state.temporaryChatDisplayMessages.set(temporaryChatId, {
      records: [
        ...records.filter((existing) => existing.message.id !== messageId),
        { message, references, ...(transportText ? { transportText } : {}) }
      ]
    })
    const outboundIds =
      this.host.state.outboundMessageIdsBySession.get(sessionId) ?? new Set<string>()
    outboundIds.add(messageId)
    this.host.state.outboundMessageIdsBySession.set(sessionId, outboundIds)
  }

  /**
   * Presentation-safe temporary-conversation mirror: the harness transcript
   * overlaid with the display records committed at send/steer time. An echoed
   * harness user message under a recorded ID keeps that ID but demotes its raw
   * parts to `transportParts`   exactly the display/transport split
   * `persistOutboundMessage` gives threads. Records not yet echoed (turn still
   * streaming) appear from the overlay so a mid-turn reload shows them.
   */
  async loadTemporaryConversation(temporaryChatId: string): Promise<AgentMessage[]> {
    const messages = await this.host.loadTemporaryChatMessages(temporaryChatId)
    const history = this.host.state.temporaryChatDisplayMessages.get(temporaryChatId)
    const records = [...(history?.records ?? [])]
    const overlaid: AgentMessage[] = []
    for (const message of messages) {
      if (message.role !== 'user') {
        overlaid.push(message)
        continue
      }
      // The echo is matched to the record it belongs to: by the client id the
      // driver was handed, or, for a harness that numbers its own transcript
      // entries (pi), by the transport text both sides still agree on.
      const index = this.matchDisplayRecord(records, message)
      if (index === -1) {
        // A harness user turn with no recorded presentation is internal
        // transport. Showing it would print a composed prompt (reference
        // block, selection wrappers, the side chat's own instruction) as if
        // the user had typed it, so the turn stays out of the conversation
        // and only its answer is shown.
        continue
      }
      const [record] = records.splice(index, 1)
      if (!record) continue
      // The echo keeps its ID but loses its raw payload   the display record
      // becomes the visible parts, the raw harness parts demote to transport.
      // The message takes back the client id every renderer call site already
      // knows, so a reload reconciles with the turn on screen instead of
      // adding a second copy under the harness's own transcript id.
      overlaid.push({
        ...message,
        id: record.message.id,
        origin: 'user',
        visibility: 'conversation',
        parts: record.message.parts,
        transportParts: message.parts,
        transportOrigin: 'orchestrator',
        createdAt: record.message.createdAt,
        references: record.references.length > 0 ? record.references : undefined
      })
    }
    // Records the transcript has not echoed yet (turn still streaming, or the
    // driver does not mirror user turns) still render: append them in recorded
    // order so a mid-turn reload keeps the conversation coherent.
    overlaid.push(...records.map((record) => record.message))
    return overlaid.sort((left, right) => left.createdAt - right.createdAt)
  }

  /**
   * The display record a rebuilt history keeps for one message.
   *
   * A record that predates this session's transcript must still name the
   * prompt it was sent with, or the first echo in a rebind's replacement
   * session would find no record and be treated as internal transport.
   */
  private displayRecordForMessage(message: AgentMessage): TemporaryChatDisplayRecord {
    const transport = message.transportParts?.find((part) => part.type === 'text')
    const transportText = transport?.type === 'text' ? transport.text : textForMessage(message)
    return {
      message,
      references: message.references ?? [],
      ...(transportText ? { transportText } : {})
    }
  }

  /**
   * Which recorded turn a harness user echo belongs to, or -1 when it is a
   * prompt the side chat never presented to the user.
   *
   * The id match covers every driver that echoes the client message id. The
   * transport-text match covers the rest (pi numbers its own transcript
   * entries), and it is exact because the text is what the engine itself sent.
   */
  private matchDisplayRecord(
    records: readonly TemporaryChatDisplayRecord[],
    message: AgentMessage
  ): number {
    const byId = records.findIndex((record) => record.message.id === message.id)
    if (byId !== -1) return byId
    const text = textForMessage(message).trim()
    if (!text) return -1
    return records.findIndex((record) => record.transportText?.trim() === text)
  }

  getTemporaryChatStatus(temporaryChatId: string): {
    active: boolean
    working?: boolean
    expiresAt?: number
  } {
    temporaryChatId = validateEntityId(temporaryChatId, 'Temporary chat ID', 256)
    const temporary = this.host.state.temporaryChats.get(temporaryChatId)
    if (!temporary) return { active: false }
    const status = this.host.sessionStatuses.get(temporary.sessionId)
    return {
      active: true,
      working:
        this.host.state.completionWaiters.has(temporary.sessionId) || status?.state === 'working',
      expiresAt: temporary.expiresAt
    }
  }

  touchTemporaryChat(temporaryChatId: string): {
    active: boolean
    expiresAt?: number
  } {
    temporaryChatId = validateEntityId(temporaryChatId, 'Temporary chat ID', 256)
    const temporary = this.host.state.temporaryChats.get(temporaryChatId)
    if (!temporary) return { active: false }
    this.refreshTemporaryChatExpiry(temporary)
    return { active: true, expiresAt: temporary.expiresAt }
  }

  refreshTemporaryChatExpiry(temporary: TemporaryChatSession): void {
    clearTimeout(temporary.expiryTimer)
    temporary.expiresAt = Date.now() + temporary.inactivityMs
    temporary.expiryTimer = setTimeout(
      () => void this.expireTemporaryChat(temporary.id),
      temporary.inactivityMs
    )
  }

  async expireTemporaryChat(temporaryChatId: string): Promise<void> {
    if (!(await this.destroyTemporaryChat(temporaryChatId))) return
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        sendToRenderer(window.webContents, 'agent:temporaryChatExpired', temporaryChatId)
      }
    }
  }

  async destroyTemporaryChat(temporaryChatId: string): Promise<boolean> {
    const temporary = this.host.state.temporaryChats.get(temporaryChatId)
    if (!temporary) return false
    this.host.state.temporaryChats.delete(temporaryChatId)
    this.host.state.temporaryChatDisplayMessages.delete(temporaryChatId)
    this.host.state.outboundMessageIdsBySession.delete(temporary.sessionId)
    // A closed side chat can never receive a reply for its blocking request, so
    // drop the gate instead of leaving an unanswerable request behind.
    this.host.units['permissions'].clearPendingPermissionsForSession(temporary.sessionId)
    clearTimeout(temporary.expiryTimer)
    const completion = this.host.state.completionWaiters.get(temporary.sessionId)
    if (completion) {
      this.host.units['runtime-connectivity'].clearCompletionWaiter(temporary.sessionId)
      completion.reject(new TemporaryChatCancelledError('Temporary chat closed'))
    }
    this.host.sessionRegistry.delete(temporary.sessionId)
    this.host.sessionStatuses.delete(temporary.sessionId)
    this.host.state.reasoningTimes.delete(temporary.sessionId)
    this.host.state.toolTimes.delete(temporary.sessionId)
    const driver = this.host.units['turns-dispatch'].driverForRuntime(
      temporary.driverId,
      temporary.accountId
    )
    if (!driver) return true
    if (temporary.isolated && supportsIsolatedSessions(driver)) {
      try {
        await driver.abort(temporary.projectPath, temporary.sessionId, temporary.isolated)
      } catch (error) {
        Logger.dev('Temporary OpenCode chat abort was incomplete:', error)
      } finally {
        driver.disposeIsolatedSession(temporary.isolated)
      }
      return true
    }
    try {
      await driver.abort(temporary.projectPath, temporary.sessionId)
    } catch (error) {
      Logger.dev('Temporary chat abort was incomplete:', error)
    }
    try {
      await driver.deleteSession?.(temporary.projectPath, temporary.sessionId)
    } catch (error) {
      Logger.dev('Temporary chat deletion was incomplete:', error)
    }
    return true
  }

  /**
   * The temporary side chat that owns a live session, if any.
   *
   * Side chats register their isolated session against the parent thread   that
   * thread owns the project root, the audit trail, and the completion waiter  
   * so this lookup is the only way to tell a side chat's session apart from the
   * parent thread's own turn.
   */
  temporaryChatForSession(sessionId: string): TemporaryChatSession | undefined {
    for (const temporary of this.host.state.temporaryChats.values()) {
      if (temporary.sessionId === sessionId) return temporary
    }
    return undefined
  }
}
