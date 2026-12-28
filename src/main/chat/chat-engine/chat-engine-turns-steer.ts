import { Logger } from '../../system/logger'
import type { IsolatedSessionHandle } from '../../drivers/isolated-session'
import { supportsIsolatedSessions } from '../../drivers/isolated-session'
import { DEFAULT_HARNESS } from '../../../lib/harness-default'
import { validateBoundedString, validateEntityId } from '../../ipc/ipc-validation'
import { SteerDeliveryFailedError } from '../../drivers/driver.interface'
import type { SteerPromptOptions } from '../../drivers/driver.interface'
import { isCioUtilityRequest } from '../../utilities/cio-utility-prompt'
import { isCioDesignRequest } from '../../utilities/cio-design-prompt'
import { isCioVideoRequest } from '../../utilities/cio-video-prompt'
import type { AuthoredWorkKind } from '../../../lib/ipc/design'
import { legacyHarnessAccountId } from '../../providers/harness-account-registry'
import type {
  AgentMessage,
  PromptAttachment,
  PromptAssignmentTaskReference,
  PromptProjectReference,
  PromptReference,
  UserMessagePresentation,
  ThreadSettings
} from '../../../lib/types'
import { isAssistantSetupThread } from '../../../lib/types'
import type { HeldSteer } from './chat-engine-types'
import { mergeHeldSteerPayload, type HeldSteerPayload } from './chat-engine-held-steer-merge'
import { rawErrorMessage } from './chat-engine-errors'
import { withoutTransportParts } from './chat-engine-message-merge'
import { formatProjectReferenceContext } from './chat-engine-message-text'
import { assertHarnessRequestCapabilities } from './chat-engine-constants'
import {
  budgetHiddenContext,
  validatePromptReferences,
  validateUserMessagePresentation
} from './chat-engine-pure'
import type { ChatEngine } from '../chat-engine'

/** ChatEngine turns-steer: one concern, moved verbatim from the composition root. */
export class ChatEngineTurnsSteer {
  constructor(private readonly host: ChatEngine) {}

  /** Resolve a child session back to the root thread session that owns its
   *  steer-hold state (child sessions never hold steers of their own). */
  rootSessionIdForSteer(sessionId: string): string {
    return this.host.state.childSessionOwners.get(sessionId)?.parentSessionId ?? sessionId
  }

  /** Register a held steer and tell renderers the undo window is open. */
  trackHeldSteer(sessionId: string, steer: HeldSteer): void {
    // Steer entry points fold an earlier held steer into the new one before
    // building it (see `mergeHeldSteer`), so a held record is never silently
    // replaced here: overwriting it would drop a message the user can still
    // see and recall.
    this.host.state.heldSteers.set(sessionId, steer)
    this.host.broadcast({ type: 'steer.held', sessionId, userMessageId: steer.userMessageId })
  }

  /**
   * Fold an earlier held steer into the message about to be steered.
   *
   * The hold keeps one record per session, so a second steer while the first
   * was still undoable used to overwrite it: the first message stayed in the
   * transcript with its recall control while its delivery was gone, and only
   * the last words ever reached the harness. Instead the earlier message is
   * removed and its words, files and references ride with the new one,
   * separated by a newline, so one merged steer leaves and both rows settle
   * together. Returns the folded payload, or null when nothing is held.
   */
  async takeHeldSteerForMerge(
    sessionId: string,
    scope: { projectId: string; conversationId: string; kind: HeldSteer['kind'] }
  ): Promise<HeldSteerPayload | null> {
    const previous = this.host.state.heldSteers.get(sessionId)
    if (!previous) return null
    if (
      previous.projectId !== scope.projectId ||
      previous.conversationId !== scope.conversationId ||
      previous.kind !== scope.kind
    ) {
      return null
    }
    this.host.state.heldSteers.delete(sessionId)
    try {
      await previous.discard()
    } catch (error) {
      Logger.error('Held steer could not be removed before merging:', error)
    }
    // The earlier row is gone from the transcript, so the merged message takes
    // its place in the conversation: the renderer drops the old bubble and the
    // surviving one carries both texts.
    this.host.broadcast({
      type: 'steer.discarded',
      sessionId,
      userMessageId: previous.userMessageId
    })
    return previous.payload
  }

  /** Deliver every held steer for a session whose last in-flight tool just
   *  ended   the undo window closes the moment the harness can absorb input. */
  async flushHeldSteers(sessionId: string, mode: 'mid-turn' | 'after-turn'): Promise<void> {
    const steer = this.host.state.heldSteers.get(sessionId)
    if (!steer) return
    if (mode === 'mid-turn') {
      this.host.state.heldSteers.delete(sessionId)
      try {
        await steer.deliverMidTurn()
      } catch (error) {
        Logger.error('Held steer delivery failed:', error)
        // The harness never absorbed the steer: keep the user's message and
        // close the undo window instead of deleting words they typed.
        this.host.broadcast({
          type: 'steer.released',
          sessionId,
          userMessageId: steer.userMessageId
        })
        return
      }
      this.host.broadcast({
        type: 'steer.delivered',
        sessionId,
        userMessageId: steer.userMessageId
      })
      return
    }
    // after-turn: the whole turn finished while the steer was held. Deliver as
    // a regular next-turn send; release on failure (the session is gone).
    this.host.state.heldSteers.delete(sessionId)
    try {
      await steer.deliverAfterTurn()
    } catch (error) {
      Logger.error('Held steer after-turn delivery failed:', error)
      this.host.broadcast({ type: 'steer.released', sessionId, userMessageId: steer.userMessageId })
      return
    }
    // The undo window closed   the steer is now an ordinary sent message.
    this.host.broadcast({ type: 'steer.delivered', sessionId, userMessageId: steer.userMessageId })
  }

  /** Drop a held steer before delivery   nothing ever reached the harness.
   *
   *  Returns what the user put into the message, so a recall can restore it in
   *  the composer queue instead of rebuilding it from the persisted row. The
   *  persisted row keeps only the reference text main validates; this payload is
   *  the original request, so an attached annotation still knows the message
   *  range or the picture its mark was drawn on.
   */
  async discardSteer(
    projectId: string,
    threadId: string,
    userMessageId: string
  ): Promise<HeldSteerPayload | null> {
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    userMessageId = validateEntityId(userMessageId, 'Message ID', 256)
    for (const [sessionId, steer] of this.host.state.heldSteers) {
      if (
        steer.projectId !== projectId ||
        steer.conversationId !== threadId ||
        steer.userMessageId !== userMessageId
      ) {
        continue
      }
      this.host.state.heldSteers.delete(sessionId)
      await steer.discard()
      this.host.broadcast({ type: 'steer.discarded', sessionId, userMessageId })
      return steer.payload
    }
    return null
  }

  /** Release any held steer for a session WITHOUT deleting it (driver reset,
   *  teardown, abort). The steer never reached the harness, but the message is
   *  the user's: it stays in the transcript so a stop or a reset can never
   *  make typed words vanish. Only an explicit undo removes it. */
  clearHeldSteers(sessionId: string): void {
    const steer = this.host.state.heldSteers.get(sessionId)
    if (!steer) return
    this.host.state.heldSteers.delete(sessionId)
    this.host.broadcast({ type: 'steer.released', sessionId, userMessageId: steer.userMessageId })
  }

  /** Append a user message to the harness's currently active native turn. */
  async steerPrompt(
    projectId: string,
    threadId: string,
    text: string,
    attachments: PromptAttachment[],
    userMessageId: string,
    promptContext?: string,
    promptReferences?: PromptReference[],
    projectReferences?: PromptProjectReference[],
    presentation?: UserMessagePresentation,
    taskReferences?: PromptAssignmentTaskReference[],
    planMode = false
  ): Promise<AgentMessage> {
    this.host.units['messages'].touchUserActivity()
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    text = validateBoundedString(text, 'Prompt', 0, 200_000)
    const hasSendableContext =
      text.length > 0 ||
      (attachments?.length ?? 0) > 0 ||
      Boolean(promptContext) ||
      (promptReferences?.length ?? 0) > 0 ||
      (projectReferences?.length ?? 0) > 0 ||
      (taskReferences?.length ?? 0) > 0
    if (text.length === 0 && !hasSendableContext) {
      throw new TypeError('Prompt must be a string between 1 and 200000 characters')
    }
    const messageId = validateEntityId(userMessageId, 'Message ID', 256)
    // A steer can arrive while the thread is still starting its turn (first
    // send, harness/account switch, planning rotation). Wait for that start to
    // bind its session before reading the thread, so the message either joins
    // the now-live turn or becomes the next turn instead of failing because no
    // session id was persisted yet.
    const startKey = `${projectId}:${threadId}`
    for (;;) {
      const pendingStarts = this.host.state.pendingThreadSendStarts.get(startKey)
      if (!pendingStarts || pendingStarts.size === 0) break
      await Promise.allSettled([...pendingStarts])
    }
    const thread = await this.host.threadManager.getThread(projectId, threadId)
    if (!thread) throw new Error(`Thread not found: ${threadId}`)
    if (this.host.state.ovenChat.remote(thread)) {
      await this.host.state.ovenChat.stop(thread)
      return this.host.sendPrompt(
        projectId,
        threadId,
        thread.settings!,
        text,
        attachments,
        undefined,
        messageId,
        promptContext,
        promptReferences,
        projectReferences,
        'user',
        presentation,
        taskReferences
      )
    }
    const brainstormKey = `${projectId}:${threadId}`
    const activeBrainstorm = this.host.state.activeBrainstormSessions.get(brainstormKey)
    const activeSessionId = activeBrainstorm?.sessionId ?? thread.sessionId
    // Assignment workers remain locked against starting independent user turns,
    // but an already-running worker may be steered from its own conversation.
    // The active-session check below keeps this narrowly scoped to a live turn;
    // auditors and every other locked orchestration task stay non-interactive.
    if (
      thread.userInputLocked &&
      thread.assignmentRole !== 'coordinator' &&
      thread.assignmentRole !== 'worker'
    ) {
      throw new Error('This Assignment task is locked. Return to its coordinator to continue.')
    }
    // A Codex auto-retry (network blip with `willRetry: true`) parks the
    // session in `waiting` while the native turn stays live. Rejecting a steer
    // there claims the turn "finished" when it is merely retrying, so accept
    // `waiting` too when the driver still reports a registered native turn;
    // the actual delivery then proves liveness and falls back to nothing.
    const steerSessionState = activeSessionId
      ? this.host.sessionStatuses.get(activeSessionId)?.state
      : undefined
    const steerSettings =
      thread.settings ??
      ({
        harnessId: DEFAULT_HARNESS,
        accountId: legacyHarnessAccountId(DEFAULT_HARNESS),
        providerId: '',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review',
        assignmentMode: false,
        loopMode: false
      } satisfies ThreadSettings)
    // A steer is a user message first: when the thread has no harness session
    // yet, or the engine's cached status says the turn is no longer live, the
    // message must still reach the harness   delivered as a regular send (a
    // fresh turn, creating the session when needed) instead of being rejected.
    // Brainstorm-isolated steers keep their guard: their target session is
    // owned by the brainstorm operation, not the thread's regular session.
    const deliverAsRegularSend = (): Promise<AgentMessage> =>
      this.host.sendPrompt(
        projectId,
        threadId,
        planMode ? { ...steerSettings, planMode } : steerSettings,
        text,
        attachments,
        undefined,
        messageId,
        promptContext,
        promptReferences,
        projectReferences,
        'user',
        presentation,
        taskReferences
      )
    if (!activeSessionId) {
      if (activeBrainstorm) {
        throw new Error('The harness turn finished before the steer message could be delivered')
      }
      return deliverAsRegularSend()
    }
    if (steerSessionState !== 'working' && steerSessionState !== 'waiting') {
      if (activeBrainstorm) {
        throw new Error('The harness turn finished before the steer message could be delivered')
      }
      return deliverAsRegularSend()
    }
    // A steer inherits the running turn's permissions. Reject a mode mismatch
    // before any delivery reaches a live turn.
    const activeTurnPlanMode =
      this.host.sessionRegistry.get(activeSessionId)?.activeTurnPlanMode === true
    if (activeTurnPlanMode !== planMode) {
      throw new Error(
        planMode
          ? 'Queue the Read-only message or wait for the current Write turn to finish.'
          : 'Queue the Write message or wait for the current Read-only turn to finish.'
      )
    }
    // Steering targets the ACTIVE session, which belongs to the harness that
    // created it   after a mid-run harness switch the active session still
    // lives in the old harness while `settings.harnessId` points at the new
    // one. Resolve the driver by the active session's owner so a steer after a
    // switch reaches the running turn instead of a foreign harness.
    const activeSessionOwner =
      this.host.sessionRegistry.get(activeSessionId)?.driverId ?? thread.sessionHarnessId
    const driverId =
      activeBrainstorm?.driverId ??
      activeSessionOwner ??
      thread.settings?.harnessId ??
      DEFAULT_HARNESS
    const activeAccountId =
      this.host.sessionRegistry.get(activeSessionId)?.accountId ?? thread.sessionAccountId
    const selectedDriverId = steerSettings.harnessId || DEFAULT_HARNESS
    const selectedAccountId = (
      await this.host.state.accountRegistry.resolve(selectedDriverId, steerSettings.accountId)
    ).id
    if (
      driverId !== selectedDriverId ||
      (activeAccountId ?? legacyHarnessAccountId(driverId)) !== selectedAccountId
    ) {
      const activeRuntime = await this.host.resolve(projectId, driverId, threadId, activeAccountId)
      this.host.state.userAbortedSessions.add(activeSessionId)
      this.clearHeldSteers(activeSessionId)
      // A stop-and-resend steers over a dying turn; the very next statement
      // sends the user's new prompt, which clears the latch again.
      await this.host.threadManager.markStoppedByUser(projectId, threadId)
      await activeRuntime.driver.abort(activeRuntime.projectPath, activeSessionId)
      this.host.sessionStatuses.set(activeSessionId, { state: 'idle' })
      // The dying turn reports nothing from its provider once it is aborted, so
      // its streamed work is recovered before the new prompt moves the
      // boundary past it.
      await this.host.units['messages-write'].persistStreamedTurnWork(
        projectId,
        threadId,
        activeSessionId
      )
      this.host.units['turns-sessions'].handleSessionIdleSignal(activeSessionId)
      await this.host.units['turns-sessions'].awaitSessionIdleFinalization(activeSessionId)
      return this.host.sendPrompt(
        projectId,
        threadId,
        steerSettings,
        text,
        attachments,
        undefined,
        messageId,
        promptContext,
        promptReferences,
        projectReferences,
        'user',
        presentation,
        taskReferences
      )
    }
    const resolved =
      activeBrainstorm ?? (await this.host.resolve(projectId, driverId, threadId, activeAccountId))
    const { driver, projectPath } = resolved
    // `waiting` is only steerable while the native turn can still take input:
    // a usage-limit reset wait parks the session in `waiting` with the turn
    // already torn down, and steering that would lose the message.
    const steerableTurn = driver.acceptsSteer ?? driver.hasActiveTurn?.bind(driver)
    if (steerSessionState === 'waiting' && steerableTurn && !steerableTurn(activeSessionId)) {
      // The native turn is already torn down   deliver as a regular send
      // instead of telling the user the turn "finished".
      return deliverAsRegularSend()
    }
    if (driver.capabilities?.steering !== true || !driver.steerPrompt) {
      throw new Error(`${driver.name} does not expose native active-turn steering`)
    }
    assertHarnessRequestCapabilities(
      driver,
      attachments,
      thread.settings?.permissionLevel ?? 'auto_review'
    )
    // A steer the user can still recall has not reached the harness yet, so a
    // second steer arriving now is the same request continued: fold it into
    // this message and drop the earlier row. The merged text leads with the
    // earlier words, so nothing the user typed is lost and both rows settle
    // together instead of only the last one sending. This runs only after the
    // steer is known to be deliverable, so a refused steer never costs the
    // words still waiting in an earlier one.
    const heldPayload = await this.takeHeldSteerForMerge(activeSessionId, {
      projectId,
      conversationId: threadId,
      kind: 'thread'
    })
    if (heldPayload) {
      const merged = mergeHeldSteerPayload(heldPayload, {
        text,
        attachments,
        promptReferences: promptReferences ?? [],
        projectReferences: projectReferences ?? [],
        taskReferences: taskReferences ?? []
      })
      text = merged.text
      attachments = merged.attachments
      promptReferences = merged.promptReferences
      projectReferences = merged.projectReferences
      taskReferences = merged.taskReferences
    }
    const hiddenPromptContext = promptContext
      ? validateBoundedString(promptContext, 'Prompt context', 1, 100_000)
      : ''
    const validatedPromptReferences = validatePromptReferences(promptReferences)
    const validatedPresentation = validateUserMessagePresentation(presentation)
    const validatedProjectReferences = await this.host.units['turns'].validateProjectReferences(
      projectId,
      projectReferences,
      thread.scopeBucketId
    )
    const projectReferenceContext = formatProjectReferenceContext(validatedProjectReferences)
    let hiddenContext = [hiddenPromptContext, projectReferenceContext].filter(Boolean).join('\n\n')
    // A steer lands inside the running turn, and that turn's SYSTEM PROMPT
    // already carries the assistant contract (authoring or run), because the
    // engine composes it on every turn of an assistant thread. Re-stating it in
    // the steer message would only add a copy to the harness transcript, so the
    // steer relies on the prompt it is already running under.
    const steerInputBudget = this.host.units['runtime-agents'].selectedModelInputBudget(
      thread.settings?.providerId,
      thread.settings?.modelId,
      projectId
    )
    let driverText = hiddenContext
      ? `${budgetHiddenContext(hiddenContext, steerInputBudget)}\n\nUser message:\n${text}`
      : text
    const userMessage = await this.host.units['messages-write'].persistOutboundMessage(
      projectId,
      threadId,
      messageId,
      text,
      driverText,
      attachments,
      validatedPromptReferences,
      validatedProjectReferences,
      validatedPresentation,
      'user'
    )
    if (this.host.state.pendingBrainstormTurns.has(activeSessionId)) {
      await this.host.state.brainstormAlignmentNotes.clearApproval(
        await this.host.units['brainstorm-review'].brainstormAlignmentRound(projectId, threadId)
      )
    }
    if (
      thread.settings &&
      (await this.host.units['runtime-agents'].modelLacksVision(projectId, thread.settings))
    ) {
      const imageDescriptionContext = await this.host.units[
        'turns-dispatch'
      ].describePromptAttachments(attachments, projectId, threadId, projectPath, activeSessionId)
      if (imageDescriptionContext) {
        hiddenContext = [imageDescriptionContext, hiddenContext].filter(Boolean).join('\n\n')
        driverText = `${budgetHiddenContext(hiddenContext, steerInputBudget)}\n\nUser message:\n${text}`
        const transportPart = userMessage.transportParts?.[0]
        if (transportPart && transportPart.type === 'text') {
          transportPart.text = driverText
          await this.host.threadManager.upsertMessages(projectId, threadId, [userMessage])
        }
      }
    }
    await this.host.units['assignment-workers'].routeTaggedAssignmentWorkers(
      thread,
      'user',
      text,
      taskReferences
    )
    const outboundIds =
      this.host.state.outboundMessageIdsBySession.get(activeSessionId) ?? new Set<string>()
    outboundIds.add(messageId)
    this.host.state.outboundMessageIdsBySession.set(activeSessionId, outboundIds)
    // Steer does not start a new turn   keep the original turn's checkpoint
    // source and start-message anchor. The scanner's window is the true turn
    // (message after final output → final output), not the steer.
    // A steer is the latest user expression in the running turn   keep it (and
    // its referenced selections) as the memory signal for when the turn ends,
    // replacing the message that originally dispatched the turn.
    const previousPendingMemoryDecision =
      this.host.state.pendingMemoryDecisions.get(activeSessionId)
    if (!isAssistantSetupThread(thread)) {
      this.host.state.pendingMemoryDecisions.set(activeSessionId, {
        userMessage: text,
        settings: steerSettings,
        references: validatedPromptReferences
      })
    }
    if (isCioUtilityRequest(text)) this.host.state.cioUtilityThreads.set(threadId, true)
    if (isCioDesignRequest(text)) this.host.state.cioDesignThreads.set(threadId, true)
    if (isCioVideoRequest(text)) this.host.state.cioVideoThreads.set(threadId, true)
    const steeredKind: AuthoredWorkKind | null = isCioVideoRequest(text)
      ? 'video'
      : isCioDesignRequest(text)
        ? 'design'
        : null
    if (steeredKind) {
      await this.host.rememberAuthoredWorkKind(projectId, threadId, steeredKind)
    }
    await this.host.units['utilities'].rearmSteerUtilities(
      driver,
      projectId,
      threadId,
      activeSessionId,
      projectPath,
      steerSettings
    )
    // A user message into the live turn supersedes a stop the user requested
    // earlier (the account-mismatch branch above latches one before its
    // stop-and-resend). Leaving the latch set discarded every event of the turn
    // this steer joined, so the message read as delivered and nothing it
    // produced ever reached the thread.
    this.host.state.userAbortedSessions.delete(activeSessionId)
    const steerOptions = {
      sessionId: activeSessionId,
      text: driverText,
      attachments,
      userMessageId: messageId
    }
    const steer = driver.steerPrompt.bind(driver) as (
      projectPath: string,
      opts: SteerPromptOptions,
      isolated?: IsolatedSessionHandle
    ) => Promise<void>
    const deliverNow = async (): Promise<void> => {
      try {
        await this.host.units['turns-dispatch'].deliverWorkPrompt(
          projectId,
          threadId,
          userMessage,
          driverText,
          async (text) => {
            const options = { ...steerOptions, text }
            if (activeBrainstorm?.isolated && supportsIsolatedSessions(driver)) {
              await steer(projectPath, options, activeBrainstorm.isolated)
            } else {
              await steer(projectPath, options)
            }
          }
        )
      } catch (error) {
        if (error instanceof SteerDeliveryFailedError) throw error
        // The turn can settle inside the race window between the working check
        // above and this delivery (auto-compaction, silent continue, retry)
        // pi considers compaction part of the working trace but the driver's
        // registered turn is already gone. A settled trace must never reject the
        // user's message: deliver it as the next regular turn instead. The
        // driver's own registered-turn probe is authoritative over the cached
        // status, which can lag a compaction or process exit by seconds.
        const state = this.host.sessionStatuses.get(activeSessionId)?.state
        // `acceptsSteer` is the authoritative probe here: a harness whose input
        // pipe is closed can still own a live process, but it can no longer
        // take the words, so treating it as a live turn rethrew the delivery
        // error and the message never arrived. A closed pipe means the steer
        // becomes the next regular turn, which rebuilds the harness first.
        const steerableTurn = driver.acceptsSteer ?? driver.hasActiveTurn?.bind(driver)
        const turnStillLive = steerableTurn
          ? steerableTurn(activeSessionId)
          : state === 'working' || state === 'waiting'
        if (turnStillLive) throw error
        Logger.info('Steer landed on a settled turn   delivering as a regular send:', {
          projectId,
          threadId,
          sessionId: activeSessionId,
          error: rawErrorMessage(error)
        })
        if (previousPendingMemoryDecision) {
          this.host.state.pendingMemoryDecisions.set(activeSessionId, previousPendingMemoryDecision)
        } else {
          this.host.state.pendingMemoryDecisions.delete(activeSessionId)
        }
        this.host.sessionStatuses.set(activeSessionId, { state: 'idle' })
        this.host.units['turns-sessions'].handleSessionIdleSignal(activeSessionId)
        await this.host.units['turns-sessions'].awaitSessionIdleFinalization(activeSessionId)
        await deliverAsRegularSend()
      }
    }
    // CodeInOven owns steer delivery timing for every harness: while the turn
    // still has a tool call in flight, hold the steer so the user can undo it.
    // The moment the last in-flight tool ends, the steer is delivered.
    if (this.host.units['utilities-tools'].hasInFlightTool(activeSessionId)) {
      this.trackHeldSteer(activeSessionId, {
        projectId,
        conversationId: threadId,
        userMessageId: messageId,
        kind: 'thread',
        payload: {
          text,
          attachments,
          // The unvalidated references are the ones the renderer sent, so they
          // still carry the anchors a recall needs (a range, a selector, a
          // mark's points). Main validates them for the harness before this
          // point, and validating again on the next send is what keeps the
          // payload from being a way around that check.
          promptReferences: promptReferences ?? [],
          projectReferences: validatedProjectReferences,
          taskReferences: taskReferences ?? []
        },
        deliverMidTurn: deliverNow,
        deliverAfterTurn: async () => {
          // The turn ended while the steer was held   it becomes the next
          // turn's regular send. persistOutboundMessage dedupes by ID, so the
          // already-persisted user message is kept as-is.
          await this.host.sendPrompt(
            projectId,
            threadId,
            steerSettings,
            text,
            attachments,
            undefined,
            messageId,
            promptContext,
            promptReferences,
            projectReferences,
            'user',
            presentation,
            taskReferences
          )
        },
        discard: async () => {
          // Remove the persisted user message   the harness never saw it, so
          // the conversation must look like the steer never happened. Deleting
          // by id touches one row: the turn is still streaming parts, and a
          // whole-transcript rewrite would drop whatever landed meanwhile.
          await this.host.threadManager.deleteAppMessages(projectId, threadId, [messageId])
        }
      })
      return withoutTransportParts(userMessage)
    }
    await deliverNow()
    return withoutTransportParts(userMessage)
  }
}
