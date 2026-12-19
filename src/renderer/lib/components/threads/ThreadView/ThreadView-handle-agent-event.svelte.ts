import { tick } from 'svelte'
import { mergeStreamedPart } from '$shared/agent-part-merge'
import { reconcilesPendingAttention } from '$lib/session-attention'
import { normalizeComposerMessage } from '../../chats/composer-mentions'
import { invoke } from '$lib/ipc.svelte'
import { messageId } from '$shared/id'
import { assignmentDraftPartId } from '$shared/assignment/assignment-draft'
import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
import {
  rendererRecovery,
  type StartAfterThreadReference
} from '$lib/stores/renderer-recovery.svelte'
import { threadMessages } from '$lib/stores/thread-messages.svelte'
import { conversationAttention } from '$lib/stores/conversation-attention.svelte'
import { scopeJobs } from '$lib/stores/scope-jobs.svelte'
import { readThreadHold } from '$lib/stores/queued-resource-wait.svelte'
import { turnSettings } from '$lib/stores/turn-settings'
import { ipcErrorMessage } from '$lib/ipc-errors'
import { agentRuns } from '$lib/stores/agent-runs.svelte'
import {
  responseReferencesState,
  type ResponseReferenceAnchor
} from '$lib/stores/response-references.svelte'
import type {
  AgentEvent,
  AgentSessionStatus,
  PromptAttachment,
  PromptAssignmentTaskReference,
  PromptProjectReference,
  PermissionRequest,
  SpecActionIntent,
  PendingAgentQuestionRequest,
  UserMessagePresentation,
  EngineeringLifecycleState
} from '$shared/types'
import { hasSelectedStage } from '$shared/engines/engineering-lifecycle-engine'
import { LiveGenerationRate, generatedTokens } from '$lib/token-rate.svelte'
import type { SendPayload } from '../ConversationController.svelte'
import type { ThreadView } from './ThreadView-board.svelte'
import { BoardUnit } from '$lib/components/board-unit'
/** One concern of the ThreadView board. */
export class ThreadViewHandleAgentEvent extends BoardUnit<ThreadView> {
  constructor(root: ThreadView) {
    super(root)
  }
  thread = $derived(this.root.props.thread ?? this.root.unmirroredTraceStartTime.mountedThread)

  // Intentional initial-value capture   view is remounted (keyed) per thread.
  // svelte-ignore state_referenced_locally
  sessionId = $state(this.thread.sessionId ?? '')

  // Live tokens-per-second tracker for the assistant message currently streaming,
  // plus finalized per-message rates kept for the turn's hover row. The tracker
  // learns its characters-per-token factor from the requests that report token
  // counts, so a harness that reports late (pi reports at each request end,
  // cline only at turn end, muse never) is estimated at its own tokenization
  // rather than a fixed average.
  liveTokenRate = new LiveGenerationRate()

  engineeringLifecycle = $state<EngineeringLifecycleState | null>(null)

  /**
   * The conversation whose permission queue this view reads and writes.
   *
   * A controller-driven conversation is its own conversation; a thread is the
   * thread on screen. The queue itself lives in the shared attention store, so
   * a request raised while this view was unmounted (or still pending across a
   * switch to a project view and back) is not owned by this mount.
   */
  private attentionConversation(): { projectId: string; conversationId: string } {
    const controller = this.root.props.controller
    return controller
      ? { projectId: controller.projectId, conversationId: controller.conversationId }
      : { projectId: this.thread.projectId, conversationId: this.thread.id }
  }

  /** The queue the composer's blocking card renders from. */
  get pendingPermissions(): PermissionRequest[] {
    const { projectId, conversationId } = this.attentionConversation()
    return conversationAttention.permissions(projectId, conversationId)
  }

  set pendingPermissions(requests: PermissionRequest[]) {
    const { projectId, conversationId } = this.attentionConversation()
    conversationAttention.set(projectId, conversationId, requests)
  }

  errorMessage = $state('')

  providerStatus = $state<AgentSessionStatus | null>(null)

  handleAgentEvent(event: AgentEvent): void {
    // A controller-driven conversation is still a real conversation when it is
    // durable (a browser tab's assistant chat is a thread of its own), so the
    // events that carry a human gate have to reach it: a question the agent asked
    // has no other surface, and a card the user never sees leaves the panel
    // blocked until the question times out. Everything else this view handles is
    // either published by the primary conversation surface, which a panel must
    // never touch, or owned by the controller's own store.
    if (this.root.props.controller) {
      if (event.type === 'question.asked' || event.type === 'question.updated') {
        // No session filter: a panel can mount before it has learned its session
        // id, and reconciling asks main for this conversation's own queue, so an
        // event belonging to another conversation costs one read and nothing else.
        void this.root.composerScope.refreshPendingQuestions()
        return
      }
      if (event.type === 'question.resolved') {
        this.root.sources.resolvedQuestionRequestIds.add(event.requestId)
        this.pendingQuestionRequests = this.pendingQuestionRequests.filter(
          (request) => request.requestId !== event.requestId
        )
      }
      return
    }

    if (
      event.type === 'spec.trace' &&
      event.projectId === this.thread.projectId &&
      event.threadId === this.thread.id
    ) {
      this.root.unmirroredTraceStartTime.knownEphemeralSessionIds.add(event.sessionId)
      this.root.sources.applySpecGenerationTrace(event.update)
      return
    }
    if (
      event.type === 'assignment.trace' &&
      event.projectId === this.thread.projectId &&
      event.threadId === this.thread.id
    ) {
      this.root.unmirroredTraceStartTime.knownEphemeralSessionIds.add(event.sessionId)
      this.root.sources.applyAssignmentGenerationTrace(event.update)
      // The offshoot is one worker, not a second conversation: its live work
      // belongs to the sub-agent panel its card opens, not to a trace of its own.
      contextSidebarState.updateSubagentDraftTrace(
        event.projectId,
        event.threadId,
        assignmentDraftPartId(event.projectId, event.threadId),
        this.root.sources.assignmentGenerationTraceParts
      )
      return
    }
    if (
      event.type === 'brainstorm.trace' &&
      event.projectId === this.thread.projectId &&
      event.threadId === this.thread.id
    ) {
      this.root.unmirroredTraceStartTime.knownEphemeralSessionIds.add(event.sessionId)
      if (event.update.type === 'refresh.failed') {
        this.errorMessage = event.update.error
      }
      return
    }
    if (
      event.type === 'checkpoint.updated' &&
      event.projectId === this.thread.projectId &&
      event.threadId === this.thread.id
    ) {
      void this.root.abortRun.refreshCompletedTurn()
      return
    }
    if (
      (event.type === 'spec.ready' ||
        event.type === 'brainstorm.ready' ||
        event.type === 'prd.ready' ||
        event.type === 'assignment.ready') &&
      event.projectId === this.thread.projectId &&
      event.threadId === this.thread.id
    ) {
      if (event.type === 'spec.ready') this.root.sources.clearSpecGenerationTrace()
      this.root.sources.clearAssignmentGenerationTrace()
      // A draft can land while the turn that asked for it is still working. The
      // artifact is ready, but the turn is not: leaving its run state alone keeps
      // the live turn from being shown as finished.
      const backgroundDraft =
        event.type === 'assignment.ready' && this.providerStatus?.state === 'working'
      if (!backgroundDraft) {
        this.root.abortRun.clearLocalTurn()
        agentRuns.setIdle(this.thread.projectId, this.thread.id)
        if (this.providerStatus?.state !== 'error') this.providerStatus = null
      }
      void this.root.submitBrainstormDecision
        .reconcileReadySpec()
        .then(() => {
          if (event.type !== 'assignment.ready') return
          // The draft landed in the background: clear the formulation state and
          // reveal the board the user just spent minutes waiting for.
          this.root.composerScope.assignmentFormulatingDurable = false
          this.root.sources.assignmentDraftError = ''
          this.root.harnessUsage.studioDocument = 'assignment'
          this.root.submitSpecDecision.showSpecStudio = true
        })
        .catch((error) => {
          this.errorMessage =
            error instanceof Error ? error.message : 'The specification could not be loaded.'
        })
      return
    }
    if (
      event.type === 'assignment.failed' &&
      event.projectId === this.thread.projectId &&
      event.threadId === this.thread.id
    ) {
      this.root.composerScope.assignmentFormulatingDurable = false
      this.root.sources.clearAssignmentGenerationTrace()
      this.root.sources.assignmentDraftError = event.error
      this.errorMessage = event.error
      return
    }
    if (event.type === 'thread.error') {
      if (event.projectId !== this.thread.projectId || event.threadId !== this.thread.id) return
      this.root.composerScope.assignmentFormulatingDurable = false
      this.root.sources.clearSpecGenerationTrace()
      this.root.sources.clearAssignmentGenerationTrace()
      this.root.buildSpecActionPrompt.restoredBusy = false
      this.root.abortRun.clearLocalTurn()
      agentRuns.setIdle(this.thread.projectId, this.thread.id)
      this.pendingPermissions = []
      this.pendingQuestionRequests = []
      this.root.sources.pendingImageDescriptorError = null
      this.root.composerScope.setProviderStatusFromIssue(event.issue)
      void this.root.abortRun.refreshCheckpoints()
      return
    }
    if (!this.sessionId) return

    switch (event.type) {
      case 'message.part.updated': {
        if (event.sessionId !== this.sessionId) return
        this.root.abortRun.acknowledgeLocalTurn()
        const streamPartIndex = this.root.pollStreamParts.streamTrace.parts.findLastIndex(
          (part) => part.id === event.part.id
        )
        this.root.pollStreamParts.streamTrace.setParts(
          streamPartIndex === -1
            ? [...this.root.pollStreamParts.streamTrace.parts, event.part]
            : this.root.pollStreamParts.streamTrace.parts.map((part, index) =>
                index === streamPartIndex ? mergeStreamedPart(part, event.part) : part
              )
        )
        // Every harness publishes its output as part snapshots, so the text
        // length is the one progress signal available everywhere. Snapshots
        // repeat the whole text, so only growth counts.
        const part = event.part
        if (part.type === 'text' || part.type === 'reasoning') {
          this.liveTokenRate.noteSnapshot(
            part.messageID,
            part.id,
            part.text.length + (part.type === 'reasoning' ? (part.summary?.length ?? 0) : 0)
          )
        }
        if (event.part.type === 'subagent') this.root.abortRun.syncOpenSubagentTabs()
        break
      }
      case 'message.part.delta': {
        if (event.sessionId !== this.sessionId) return
        this.root.abortRun.acknowledgeLocalTurn()
        if (event.delta.length > 0) {
          this.liveTokenRate.noteDelta(event.messageId, event.partId, event.delta.length)
        }
        break
      }
      case 'message.completed': {
        if (event.sessionId !== this.sessionId) return
        this.root.studioTemporaryChatContext.recordGenerationUsage(event)
        this.root.abortRun.acknowledgeLocalTurn()
        // Record what the harness reported before closing the window, so this
        // request's own count teaches the characters-per-token calibration, and
        // in the scope the harness declared: a per-request count is summed
        // across the message's requests instead of keeping the largest.
        if (event.tokens && generatedTokens(event.tokens) > 0) {
          this.liveTokenRate.noteReported(
            event.messageId,
            generatedTokens(event.tokens),
            event.tokenUsageScope ?? 'message'
          )
        }
        // The request's generation window ends here, so the next request starts
        // a fresh one and the tool wait between them is never counted.
        this.liveTokenRate.completeRequest(event.messageId)
        if (event.compaction) {
          this.root.abortRun.turnSawCompaction = true
        } else {
          this.root.abortRun.turnSawAnswer = true
        }
        if (event.error) {
          this.root.abortRun.clearLocalTurn()
          agentRuns.setIdle(this.thread.projectId, this.thread.id)
          // The user intentionally stopped this turn   its abort error is not
          // a session failure, so never surface the error banner.
          if (!this.root.abortRun.userRequestedStop) {
            if (event.issue) {
              this.root.composerScope.setProviderStatusFromIssue(event.issue)
            } else {
              this.errorMessage = event.error
            }
          }
        }
        break
      }
      case 'usage.updated': {
        if (event.sessionId !== this.sessionId) return
        this.root.studioTemporaryChatContext.recordGenerationUsage(event)
        if (event.tokens && generatedTokens(event.tokens) > 0) {
          this.liveTokenRate.noteReported(
            event.messageId,
            generatedTokens(event.tokens),
            event.tokenUsageScope ?? 'message'
          )
        }
        break
      }
      case 'session.idle': {
        if (event.sessionId !== this.sessionId) return
        this.liveTokenRate.settle()
        if (this.liveTokenRate.messageId) {
          const finalizedId = this.liveTokenRate.messageId
          const observation = this.liveTokenRate.observation()
          const rate = this.liveTokenRate.finalize()
          if (rate !== null) {
            this.root.unmirroredTraceStartTime.finalizedTokenRates[finalizedId] = rate
            if (observation)
              this.root.switchProject.finalizedGenerationObservation = {
                messageId: finalizedId,
                observation
              }
          }
        }
        const interruptedCompaction = this.root.abortRun.compactionInterrupted()
        if (!this.root.abortRun.setIdleFromSession()) return
        if (interruptedCompaction) {
          this.root.unmirroredTraceStartTime.compactionInterruptedNotice =
            'Context compaction was interrupted before your message could be processed. Send it again to continue.'
        }
        // Error and will-retry cards survive idle (the scheduled auto-resume
        // owns the session now); everything else clears.
        if (this.providerStatus?.state !== 'error' && this.providerStatus?.state !== 'waiting') {
          this.providerStatus = null
        }
        void this.root.pollStreamParts.refreshStreamTailAfterTurn()
        void this.root.abortRun.refreshCheckpoints()
        setTimeout(() => void this.root.studioTemporaryChatContext.refreshEfficiencyKpis(), 100)
        this.root.composerScope.scheduleReadySpecReconcile()
        this.root.steerQueuedMessage.scheduleIdleAttention()
        break
      }
      case 'session.error': {
        if (event.sessionId !== this.sessionId) return
        this.liveTokenRate.clear()
        this.root.abortRun.clearLocalTurn()
        agentRuns.setIdle(this.thread.projectId, this.thread.id)
        this.pendingPermissions = []
        this.pendingQuestionRequests = []
        this.root.sources.pendingImageDescriptorError = null
        if (!this.root.abortRun.userRequestedStop) {
          if (event.issue) {
            this.root.composerScope.setProviderStatusFromIssue(event.issue)
          } else {
            this.errorMessage = event.error ?? 'The harness session failed.'
          }
        }
        void this.root.pollStreamParts.refreshStreamTailAfterTurn()
        void this.root.abortRun.refreshCheckpoints()
        break
      }
      case 'session.status': {
        if (event.sessionId !== this.sessionId) return
        const previousProviderStatus = this.providerStatus
        const preserveRawError =
          previousProviderStatus?.state === 'error' &&
          Boolean(previousProviderStatus.issue.rawError) &&
          event.status.state === 'error' &&
          !event.status.issue.rawError
        if (
          !preserveRawError &&
          (event.status.state !== 'idle' || previousProviderStatus?.state !== 'error')
        ) {
          this.providerStatus = event.status
        }
        if (event.status.state === 'working') {
          this.root.buildSpecActionPrompt.restoredBusy = false
          this.root.abortRun.acknowledgeLocalTurn()
          this.root.steerQueuedMessage.idleAttentionHandled = false
          this.root.currentWorkingTraceAttribution.ensureLiveWorkingSelection()
          agentRuns.setBusy(
            this.thread.projectId,
            this.thread.id,
            true,
            this.root.submitBrainstormDecision.latestUserMessageId(),
            event.status.state === 'working' ? event.status.startedAt : undefined
          )
          this.errorMessage = ''
        } else if (event.status.state === 'waiting') {
          this.root.buildSpecActionPrompt.restoredBusy = false
          this.root.abortRun.acknowledgeLocalTurn()
          if (!this.root.abortRun.setIdleFromSession()) return
          this.errorMessage = ''
          // 'waiting' is the status a paused permission/question turn reports,
          // but the only other update this triggers is the raw
          // permission.asked/question.asked push, gated on an exact sessionId
          // match. If that push is missed (or its sessionId no longer matches
          // this view's current session), the request card never appears
          // until the view remounts and re-fetches from scratch. Reconcile the
          // authoritative pending queues the same way the 'idle' transition
          // already does below, so a missed push self-heals instead of
          // requiring the user to leave and come back.
          if (reconcilesPendingAttention(event.status.state))
            this.root.steerQueuedMessage.scheduleIdleAttention()
        } else if (event.status.state === 'idle') {
          const interruptedCompaction = this.root.abortRun.compactionInterrupted()
          if (!this.root.abortRun.setIdleFromSession()) return
          if (interruptedCompaction) {
            this.root.unmirroredTraceStartTime.compactionInterruptedNotice =
              'Context compaction was interrupted before your message could be processed. Send it again to continue.'
          }
          // Error and will-retry cards survive idle; everything else clears.
          if (
            previousProviderStatus?.state !== 'error' &&
            previousProviderStatus?.state !== 'waiting'
          ) {
            this.providerStatus = null
          }
          this.root.composerScope.scheduleReadySpecReconcile()
          if (reconcilesPendingAttention(event.status.state))
            this.root.steerQueuedMessage.scheduleIdleAttention()
        } else {
          this.root.abortRun.clearLocalTurn()
          agentRuns.setIdle(this.thread.projectId, this.thread.id)
        }
        break
      }
      case 'permission.asked': {
        if (
          event.sessionId !== this.sessionId &&
          !this.root.unmirroredTraceStartTime.knownEphemeralSessionIds.has(event.sessionId)
        )
          return
        this.pendingPermissions = [
          ...this.pendingPermissions.filter((request) => request.id !== event.permission.id),
          event.permission
        ]
        break
      }
      case 'permission.replied': {
        if (
          event.sessionId !== this.sessionId &&
          !this.root.unmirroredTraceStartTime.knownEphemeralSessionIds.has(event.sessionId)
        )
          return
        this.pendingPermissions = this.pendingPermissions.filter(
          (request) => request.id !== event.requestId
        )
        break
      }
      case 'permission.updated': {
        if (
          event.sessionId !== this.sessionId &&
          !this.root.unmirroredTraceStartTime.knownEphemeralSessionIds.has(event.sessionId)
        )
          return
        // The deadline moves under the card (armed when the user goes idle,
        // cleared while they are active), so the request keeps the timer the
        // main process is actually running.
        this.pendingPermissions = this.pendingPermissions.map((request) =>
          request.id === event.requestId ? { ...request, expiresAt: event.expiresAt } : request
        )
        break
      }
      case 'imageDescriptor.error': {
        if (event.projectId !== this.thread.projectId || event.threadId !== this.thread.id) return
        this.root.sources.pendingImageDescriptorError = event.request
        break
      }
      case 'imageDescriptor.resolved': {
        if (event.projectId !== this.thread.projectId || event.threadId !== this.thread.id) return
        if (this.root.sources.pendingImageDescriptorError?.id === event.requestId) {
          this.root.sources.pendingImageDescriptorError = null
        }
        break
      }
      case 'question.asked': {
        if (event.sessionId !== this.sessionId) return
        void this.root.composerScope.refreshPendingQuestions()
        break
      }
      case 'question.updated': {
        if (event.sessionId !== this.sessionId) return
        void this.root.composerScope.refreshPendingQuestions()
        break
      }
      case 'question.resolved': {
        if (event.sessionId !== this.sessionId) return
        this.root.sources.resolvedQuestionRequestIds.add(event.requestId)
        this.pendingQuestionRequests = this.pendingQuestionRequests.filter(
          (request) => request.requestId !== event.requestId
        )
        break
      }
    }
  }

  pendingQuestionRequests = $state<PendingAgentQuestionRequest[]>([])

  private planRequestId = $state<string>()
  planReady = $derived.by(() => {
    if (!this.planRequestId || this.errorMessage) return false
    const rows = this.root.loadOlderMessages.messages
    return (
      rows.at(-1)?.role === 'assistant' &&
      rows.findLast((row) => row.role === 'user')?.id === this.planRequestId
    )
  })

  async sendMessage(
    text: string,
    attachments: PromptAttachment[],
    specAction?: SpecActionIntent,
    direct?: boolean,
    promptContext?: string,
    promptReferences: ResponseReferenceAnchor[] = [],
    projectReferences: PromptProjectReference[] = [],
    presentation?: UserMessagePresentation,
    taskReferences: PromptAssignmentTaskReference[] = [],
    restorable?: boolean,
    startAfterThreads: StartAfterThreadReference[] = [],
    /** The transcript row this send already owns (message editing). The
     *  optimistic message is rewritten in place under this id instead of a new
     *  one being appended, so the reader's message never leaves the screen and
     *  is never shown twice. */
    userMessageId?: string,
    planMode = false
  ): Promise<void> {
    if (this.root.props.controller) {
      this.errorMessage = ''
      this.providerStatus = null
      // A stale transport/load error must not keep the provider status card on
      // screen while the new turn runs   the same rule the thread path follows
      // by clearing cached error state at send time.
      this.root.props.controller.clearError()
      this.root.steerQueuedMessage.idleAttentionHandled = false
      // Snapshot the selection this turn starts with before anything else can
      // change it   identical to the thread path, so mid-turn composer edits
      // never re-label the running trace.
      this.root.currentWorkingTraceAttribution.captureLiveWorkingSelection()
      // A controller-driven conversation queues exactly like the primary
      // surface: while the agent is busy a plain send parks behind the running
      // turn instead of opening a second one, and a direct send steers the live
      // turn. A temporary side chat is keyed by its own id in the same FIFO
      // queue (its synthetic thread id IS the side chat's id), so the queue card
      // and the mounted drain below work unchanged. Dispatching a second
      // `sendTemporaryPrompt` instead would run two turns on one session and
      // leave the first reply unanswered.
      const controllerKind = this.root.props.controller.kind
      const dependencyThreads =
        controllerKind === 'thread'
          ? startAfterThreads.filter(
              (reference) => reference.id !== this.thread.id && reference.id.length > 0
            )
          : []
      if (dependencyThreads.length > 0 || (this.root.switchProject.busy && !direct)) {
        this.root.steerQueuedMessage.parkComposerSend({
          text: normalizeComposerMessage(text, projectReferences),
          attachments,
          promptContext,
          promptReferences,
          projectReferences,
          presentation,
          taskReferences,
          startAfterThreads: dependencyThreads
        })
        return
      }
      // The device can hold a turn the thread is ready to start. Parking it
      // puts the message behind the queue card, whose gate says why the turn
      // has not started and re-runs this send once the machine has room. A side
      // chat asks the gate through its parent thread, which is what owns the
      // machine reading.
      if (
        !direct &&
        (await readThreadHold(
          this.root.handleAgentEvent.thread.projectId,
          controllerKind === 'thread'
            ? this.root.handleAgentEvent.thread.id
            : (this.root.props.controller.parentThreadId ?? this.root.handleAgentEvent.thread.id)
        )) !== null
      ) {
        this.root.steerQueuedMessage.parkComposerSend({
          text: normalizeComposerMessage(text, projectReferences),
          attachments,
          promptContext,
          promptReferences,
          projectReferences,
          presentation,
          taskReferences,
          startAfterThreads: dependencyThreads
        })
        return
      }
      const payload: SendPayload = {
        text,
        attachments,
        specAction,
        direct,
        promptContext,
        promptReferences,
        projectReferences,
        presentation,
        taskReferences,
        ...(userMessageId ? { userMessageId } : {})
      }
      // The controller appends the message optimistically and then holds this
      // promise until the whole turn is over (a temporary chat's transport spans
      // it), so follow the words to the tail the way the thread path does
      // instead of waiting for the answer before deciding where the viewport is.
      const dispatch = this.root.props.controller.send(payload)
      await tick()
      this.root.loadOlderMessages.scrollToLatest()
      await dispatch
      this.root.sources.recordModelUse()
      return
    }

    const msg = normalizeComposerMessage(text, projectReferences)
    const hasAttachments = (attachments?.length ?? 0) > 0
    const hasProjectReferences = (projectReferences?.length ?? 0) > 0
    const hasTaskReferences = (taskReferences?.length ?? 0) > 0
    const hasPromptReferences = (promptReferences?.length ?? 0) > 0
    const hasPromptContext = Boolean(promptContext)
    // Allow an empty message when there is attached context   a user comment on
    // a response selection, files, or references   so those alone can be sent.
    if (
      !msg &&
      !hasAttachments &&
      !hasProjectReferences &&
      !hasTaskReferences &&
      !hasPromptReferences &&
      !hasPromptContext
    ) {
      return
    }
    if (this.root.harnessUsage.specFormulating && specAction !== 'request') return
    // Achievement implements autonomously: its audit contract is the approved
    // Spec when the thread has one, and otherwise the goal captured from the
    // request or this conversation. Blocking the send on an approved Spec is what
    // stopped a thread told to keep going until the goal was reached.
    if (
      !planMode &&
      specAction === undefined &&
      this.engineeringLifecycle?.activeStage === 'achievement'
    ) {
      specAction = 'implement'
    }
    const dependencyThreads = startAfterThreads.filter(
      (reference) => reference.id !== this.thread.id && reference.id.length > 0
    )
    // A scope worktree still building for this thread owns the next send: park
    // the message behind the scope switch so it runs in the new scope instead
    // of the old one. Direct steers cannot bypass it because the checkout the
    // message must run in does not exist yet.
    const pendingScopeSwitch =
      !this.root.loadOlderMessages.hasController &&
      scopeJobs.hasPendingScopeJob(this.thread.projectId, this.thread.id)
    if (
      dependencyThreads.length > 0 ||
      (this.root.switchProject.busy && !direct) ||
      pendingScopeSwitch
    ) {
      this.root.steerQueuedMessage.parkComposerSend({
        planMode,
        text: msg,
        attachments,
        promptContext,
        promptReferences,
        projectReferences,
        presentation,
        taskReferences,
        startAfterThreads: dependencyThreads
      })
      return
    }

    // The words left the composer on submit, so they enter the transcript now,
    // before the gate reading and the Engineering lookups below go to the main
    // process. Waiting for those first left the screen empty for a round-trip,
    // which on a slow machine reads as the message being lost. An edit already
    // owns its row, so only a fresh send is staged.
    const stagedMessageId = userMessageId ? undefined : messageId()
    if (stagedMessageId) {
      threadMessages.stage(
        this.thread.projectId,
        this.thread.id,
        stagedMessageId,
        msg,
        attachments,
        promptReferences,
        projectReferences,
        presentation
      )
    }
    let handedOff = false
    const { projectId, id } = this.thread
    const turnUserMessageId = userMessageId ?? stagedMessageId ?? messageId()
    // The click is the work. Everything between here and the dispatch is a
    // round-trip the reader must not have to watch go idle: the device gate, the
    // Engineering lookups, the PRD workflow, and, after a provider or account
    // switch, binding and spawning a whole new harness. Sending used to mark the
    // run busy only after those, so the row kept the previous turn's settled
    // status and read done for as long as the machine took to answer. Busy is
    // set here, and every path that does not start a turn restores the state it
    // found in `finally` below.
    const busyBeforeSend = agentRuns.isBusy(projectId, id)
    let turnBegun = false
    agentRuns.setBusy(projectId, id, true, turnUserMessageId)
    agentRuns.beginDispatch(projectId, id)
    try {
      // The device can hold a turn this thread is ready to start. Parking the send
      // is the protection: the queue card names the device reading, and the gate
      // re-runs the send when the machine has room again.
      if (
        !direct &&
        (await readThreadHold(
          this.root.handleAgentEvent.thread.projectId,
          this.root.handleAgentEvent.thread.id
        )) !== null
      ) {
        this.root.steerQueuedMessage.parkComposerSend({
          planMode,
          text: msg,
          attachments,
          promptContext,
          promptReferences,
          projectReferences,
          presentation,
          taskReferences,
          startAfterThreads: dependencyThreads
        })
        return
      }

      const selectedAssignment =
        this.engineeringLifecycle?.activeStage === 'assignment' ||
        this.engineeringLifecycle?.humanGate === 'assignment_approval'
      if (!planMode && selectedAssignment && specAction === undefined) {
        // A Spec that exists but is not approved still owns the Assignment, so ask
        // for approval first. Only while no Assignment exists yet: once the board
        // is there, the message belongs to the Assignment conversation.
        if (
          this.root.submitBrainstormDecision.spec &&
          this.root.submitBrainstormDecision.spec.status !== 'approved' &&
          this.root.submitSpecDecision.assignment === null
        ) {
          this.root.submitSpecDecision.assignmentError =
            'Approve the Spec before generating an Assignment from it.'
          return
        }
        if (this.engineeringLifecycle?.activeStage === undefined) {
          this.engineeringLifecycle = (
            await invoke('engineeringLifecycle:start', this.thread.projectId, this.thread.id)
          ).state
        }
        // Fall through on purpose: an Assignment-stage message is the Assignment
        // interview. The Sr. Engineer either submits the task graph or asks the
        // questions the thread and the message together cannot settle.
      }

      const lifecycleStarted =
        this.engineeringLifecycle !== null &&
        this.engineeringLifecycle !== undefined &&
        this.engineeringLifecycle.startedAt !== undefined
      const selectedPrd =
        this.engineeringLifecycle?.activeStage === 'prd' ||
        (hasSelectedStage(this.engineeringLifecycle, 'prd') &&
          this.engineeringLifecycle?.activeStage === undefined &&
          !lifecycleStarted)
      // Read once: the entry card below and the PRD branch further down both need
      // the persisted PRD workflow stage.
      const selectedPrdWorkflow =
        !planMode && selectedPrd
          ? await invoke('prd:ensureWorkflow', this.thread.projectId, this.thread.id)
          : null

      // PRD/Spec need context: show the "Brainstorm first | Jump directly into…"
      // card at SEND time, never when the Toolbox switch is toggled. Jumping in
      // still lets the Sr. Engineer align   it just skips the Brainstorm document.
      const entryPrd = hasSelectedStage(this.engineeringLifecycle, 'prd')
      const entrySpec = hasSelectedStage(this.engineeringLifecycle, 'spec')
      if (
        !planMode &&
        this.engineeringLifecycle &&
        this.engineeringLifecycle.activeStage === undefined &&
        !hasSelectedStage(this.engineeringLifecycle, 'brainstorm') &&
        !hasSelectedStage(this.engineeringLifecycle, 'assignment') &&
        !hasSelectedStage(this.engineeringLifecycle, 'achievement') &&
        (entryPrd || entrySpec)
      ) {
        // A resolved entry choice, not a produced document, is what makes the
        // message routable. Asking for documents reopened the card on every later
        // send, because both choices leave them absent for a while: "Start PRD"
        // moves the PRD workflow to `drafting` and "Brainstorm first" saves the
        // entry on the Brainstorm workflow.
        const contextReady = entryPrd
          ? !selectedPrd || selectedPrdWorkflow?.stage !== 'choice_pending'
          : Boolean(
              this.root.editVideoNote.brainstorm?.status === 'finalized' ||
              this.root.harnessUsage.prd !== null ||
              this.root.submitBrainstormDecision.spec !== null ||
              this.root.submitBrainstormDecision.brainstormWorkflow?.entryChoice !== undefined
            )
        if (!contextReady) {
          // Park the send and hand its draft back while the card is up. Returning
          // without this dropped both: the composer had already cleared its
          // buffer, and nothing resent the message once the choice resolved.
          this.root.editVideoNote.pendingEntrySend = {
            text,
            attachments,
            ...(direct ? { direct } : {}),
            ...(promptContext ? { promptContext } : {}),
            ...(specAction ? { specAction } : {}),
            ...(presentation ? { presentation } : {}),
            promptReferences,
            projectReferences,
            taskReferences,
            startAfterThreads
          }
          rendererRecovery.setDraft(
            this.thread.projectId,
            this.thread.id,
            text,
            attachments,
            projectReferences,
            taskReferences
          )
          if (promptReferences.length > 0) {
            responseReferencesState.setForThread(
              this.thread.projectId,
              this.thread.id,
              promptReferences
            )
            this.root.steerQueuedMessage.scheduleResponseHighlightRestore(promptReferences)
          }
          this.root.currentWorkingTraceAttribution.composerRestoreKey += 1
          if (this.root.editVideoNote.pendingEngineeringEntry === null) {
            this.root.editVideoNote.pendingEngineeringEntry = entryPrd ? 'prd' : 'spec'
          }
          return
        }
      }

      if (
        !planMode &&
        selectedPrd &&
        selectedPrdWorkflow?.stage !== 'brainstorming' &&
        specAction === undefined
      ) {
        if (selectedPrdWorkflow?.stage === 'choice_pending') {
          this.root.harnessUsage.prdError =
            'Choose Brainstorm first or Start PRD before sending the requirements.'
          return
        }
        // The PRD stage is conversational: this message becomes an ordinary turn
        // under the PRD prompt, and the agent either writes the document or asks the
        // product questions the document still needs. The document itself arrives
        // through the `prd.ready` broadcast once the agent submits it.
        this.root.harnessUsage.prdError = ''
        if (this.engineeringLifecycle?.activeStage === undefined) {
          this.engineeringLifecycle = (
            await invoke('engineeringLifecycle:start', this.thread.projectId, this.thread.id)
          ).state
        }
      }

      this.root.sources.recordModelUse()

      // Follow the new message only when the reader is already at the tail. A
      // reader scrolled up into history keeps their position: the optimistic
      // message lands at the tail off-screen, and on-screen messages must never
      // unmount   releasing the tail lock here would re-window and hide them.
      this.root.steerQueuedMessage.idleAttentionHandled = false

      // Persist settings as last-used. Each family seeds its own store, so the
      // next chat or assistant task inherits this thread's model, thinking level
      // and File System state, never another family's configuration.
      this.root.sources.commitSettings(this.root.loadOlderMessages.settings)

      this.errorMessage = ''
      this.providerStatus = null

      // The turn this send owns was already marked busy at the click; this is
      // the point it becomes the local turn the session reports against, so a
      // session event that ends a run may now settle it.
      this.root.buildSpecActionPrompt.beginLocalTurn(turnUserMessageId)
      this.root.currentWorkingTraceAttribution.captureLiveWorkingSelection()
      turnBegun = true
      // Nothing has reported this turn yet: the harness session still has to be
      // bound (and, after a provider or harness switch, created and spawned while
      // the orphaned one is released). The persisted row keeps the previous turn's
      // settled status for that whole window, and the session binding is published
      // as a thread update, so the settle repair has to know this turn is waiting
      // on its first live state instead of reading that row as its end.
      agentRuns.beginDispatch(projectId, id)

      // Set the moment the dispatch settles: from that instant the prompt is the
      // agent's, and everything the rest of this block does (the scroll, the
      // Engineering reconciliation) is bookkeeping around a turn that is already
      // running. A failure in that bookkeeping must never hand the message back to
      // the composer   the buffer the user just emptied would refill with the
      // words the agent is already answering, which reads as "the send did nothing"
      // even though the work started.
      let dispatched = false
      try {
        handedOff = true
        this.planRequestId = planMode ? turnUserMessageId : undefined
        const sendPromise = threadMessages.send(
          projectId,
          id,
          turnSettings(this.root.loadOlderMessages.settings, planMode),
          msg,
          attachments,
          specAction,
          turnUserMessageId,
          this.root.currentWorkingTraceAttribution.prepareSessionForSend,
          promptContext,
          promptReferences,
          projectReferences,
          presentation,
          taskReferences
        )
        // Wait for the DOM to reflect the optimistic message, then follow it.
        // A send is the reader acting on the conversation, so it always returns
        // them to the tail, and the view may have opened anywhere above it (a
        // restore): leaving the message they just sent below the fold would read
        // as the send doing nothing. `scrollToLatest` also takes the viewport
        // out of the open restore's hands, which is what a restore still in
        // flight (a thread opened and answered immediately) would otherwise do
        // right after this scroll.
        await tick()
        this.root.loadOlderMessages.scrollToLatest()
        await sendPromise
        dispatched = true
        if (this.root.submitBrainstormDecision.engineeringOn) {
          await this.root.submitBrainstormDecision.reconcileReadySpec()
          if (this.root.submitBrainstormDecision.brainstormWorkflow?.stage === 'choice_pending') {
            this.root.abortRun.clearLocalTurn()
            agentRuns.setIdle(projectId, id)
          }
        }
      } catch (error) {
        this.root.abortRun.clearLocalTurn()
        agentRuns.setIdle(projectId, id)
        const failure = ipcErrorMessage(error, 'The prompt could not be sent.')
        this.errorMessage = failure
        // Only when the message never reached the conversation   the agent never
        // started working, so nothing on screen owns the words   is it put back in
        // the composer. Once `dispatched` is set the optimistic user message is
        // that copy, and a later failure has to leave the composer empty.
        if (restorable && !dispatched) {
          rendererRecovery.setDraft(
            projectId,
            id,
            msg,
            attachments,
            projectReferences,
            taskReferences
          )
          // The restored draft is now the only durable copy of words the
          // database never saw, and the debounce can lose it to a crash or
          // force-quit. Write it through at once.
          rendererRecovery.persistQueuedNow()
          this.root.currentWorkingTraceAttribution.composerRestoreKey += 1
        }
        if (promptReferences.length > 0) {
          responseReferencesState.setForThread(projectId, id, promptReferences)
          this.root.steerQueuedMessage.scheduleResponseHighlightRestore(promptReferences)
        }
        void this.root.abortRun.refreshCheckpoints()
        if (specAction === 'request') {
          throw error instanceof Error ? error : new Error(failure)
        }
      }
    } finally {
      // Parked, refused or failed before the send took the row: the queue card
      // or the restored draft owns the words now, never a second transcript copy.
      if (stagedMessageId && !handedOff) {
        threadMessages.unstage(this.thread.projectId, this.thread.id, stagedMessageId)
      }
      // A send that never became a turn (parked behind the gate, refused by an
      // entry card, stopped by a PRD error) hands the status back exactly as it
      // found it. A send that began its turn keeps it: only the run itself may
      // settle it now.
      if (!busyBeforeSend && !turnBegun) agentRuns.setIdle(projectId, id)
    }
  }
}
