import type {
  AgentAccountUsage,
  AgentAccountUsageOverrides,
  AgentArtifact,
  AgentContextCapabilities,
  AgentMessage,
  AgentModelSelection,
  AgentRunningProcess,
  AgentSecretSubmission,
  AgentSecretDraft,
  AgentSessionStatus,
  AgentToolCatalog,
  AssignmentDraftStart,
  AssignmentPlan,
  AttachmentStorageScope,
  AuditGenerationRequest,
  AuditReport,
  BrainstormDocument,
  BrainstormEntryChoice,
  BrainstormPrototypeFidelity,
  DraftAttachmentMove,
  EngineeringSpec,
  EngineeringSpecContent,
  HeartbeatConfig,
  HeldSteerPayload,
  ImageDescriptorErrorRequest,
  ImageDescriptorReplyAction,
  PendingAgentQuestionRequest,
  PermissionReply,
  PermissionRequest,
  PrdDocument,
  PromptAssignmentTaskReference,
  PromptAttachment,
  PromptProjectReference,
  PromptReference,
  ProviderCatalog,
  ProviderCatalogRefreshOptions,
  ScopedHarnessCommand,
  SpecActionIntent,
  SpecGenerationRequest,
  StickyNote,
  StickyNoteAppearance,
  StickyNoteSummary,
  Thread,
  ThreadNote,
  ThreadSettings,
  UserMessagePresentation
} from '../types'
import type { DelegatedAttentionEntry } from '../delegated-attention'
import type { Contract } from './contract-helpers'

export const invokeAgentContract = {
  'agent:chooseBrainstormEntry': {} as Contract<
    [projectId: string, threadId: string, choice: BrainstormEntryChoice],
    BrainstormDocument | EngineeringSpec | null
  >,
  'agent:reviewBrainstorm': {} as Contract<
    [
      projectId: string,
      threadId: string,
      brainstormId: string,
      version: number,
      note: string,
      prototypeRequest?: { fidelity: BrainstormPrototypeFidelity; count?: number }
    ],
    BrainstormDocument
  >,
  'agent:finalizeBrainstorm': {} as Contract<
    [projectId: string, threadId: string, brainstormId: string, version: number, note?: string],
    EngineeringSpec | BrainstormDocument
  >,
  'agent:generatePrd': {} as Contract<
    [
      projectId: string,
      threadId: string,
      settings: ThreadSettings,
      instructions: string,
      attachments: PromptAttachment[],
      userMessageId: string
    ],
    PrdDocument
  >,
  'agent:abort': {} as Contract<[projectId: string, threadId: string], void>,
  'agent:compact': {} as Contract<[projectId: string, threadId: string], void>,
  'agent:checkpoint': {} as Contract<[projectId: string, threadId: string], void>,
  'agent:answerQuestion': {} as Contract<
    [projectId: string, threadId: string, requestId: string, answers: string[][]],
    void
  >,
  'agent:answerSecret': {} as Contract<
    [projectId: string, threadId: string, requestId: string, secrets: AgentSecretSubmission[]],
    void
  >,
  'agent:dismissQuestion': {} as Contract<
    [projectId: string, threadId: string, requestId: string],
    void
  >,
  'agent:ensureSession': {} as Contract<
    [projectId: string, threadId: string, requestedDriverId?: string],
    string
  >,
  /**
   * Start the thread's harness session before its next prompt needs it, so a
   * first message does not pay for the spawn while the user waits.
   *
   * Best-effort by design: it resolves false when the driver has no transport to
   * warm or the warm-up failed, and the send that follows starts the session the
   * normal way either way.
   */
  'agent:warmSession': {} as Contract<[projectId: string, threadId: string], boolean>,
  'agent:ensureInitialSpec': {} as Contract<[projectId: string, threadId: string], EngineeringSpec>,
  /**
   * The conversation that owns a live harness session.
   *
   * A window routes streamed parts by session id, so a binding it never learned
   * (or one a slower read overwrote with the thread's previous session) makes it
   * drop a whole turn's work in silence. This is the lookup that lets it adopt
   * the right binding from the first event it cannot place.
   */
  'agent:threadForSession': {} as Contract<
    [sessionId: string],
    { projectId: string; threadId: string } | null
  >,
  'agent:getSessionStatus': {} as Contract<
    [projectId: string, threadId: string],
    AgentSessionStatus | null
  >,
  'agent:dismissSessionError': {} as Contract<
    [projectId: string, threadId: string, sessionId: string],
    void
  >,
  'agent:getChildSessionStatus': {} as Contract<
    [projectId: string, threadId: string, sessionId: string],
    AgentSessionStatus | null
  >,
  'agent:retryChildSession': {} as Contract<
    [projectId: string, threadId: string, sessionId: string],
    void
  >,
  /**
   * Run a pawn agent again from its own thread, on the model the caller picked.
   *
   * A pawn takes no user prompt, so its retry is the one action the person
   * watching it must still be able to take without a conversation: a rate limit,
   * a paused provider, or a task spawned on the wrong model or thinking level.
   *
   * The pick rides along with the click instead of being read back from the
   * thread row: the picker saves asynchronously, and a retry that read the row
   * could race that write and run the model the reader just moved away from. It
   * is persisted here first, so the run and the thread agree afterwards.
   */
  'agent:retryPawnRun': {} as Contract<
    [projectId: string, threadId: string, settings?: ThreadSettings],
    void
  >,
  /**
   * Whether an open pawn thread is running, and the failure it ended on when it is
   * not. A pawn takes no user prompt, so this is what its locked card reads to
   * report a rate limit and offer the retry the reader cannot reach otherwise.
   */
  'agent:getPawnRunState': {} as Contract<
    [projectId: string, threadId: string],
    { pawn: boolean; running: boolean; failure: string | null }
  >,
  /**
   * Settle the pawn runs a crash left behind.
   *
   * Opening the board is the moment their truth matters, and it is cheap: one
   * mirror read per pawn that still claims to be running.
   */
  'agent:repairPawnRuns': {} as Contract<[projectId: string, spawnerThreadId: string], void>,
  'agent:retryAssignmentWorker': {} as Contract<
    [projectId: string, coordinatorThreadId: string, workerThreadId: string],
    AssignmentPlan
  >,
  /** Switch a not-reporting worker back on and ask it to report to the Sr. Engineer. */
  'agent:reportWorkerToCoordinator': {} as Contract<
    [projectId: string, coordinatorThreadId: string, workerThreadId: string],
    AssignmentPlan
  >,
  'agent:resumeAssignmentAttention': {} as Contract<
    [projectId: string, coordinatorThreadId: string],
    AssignmentPlan
  >,
  'agent:abortChildSession': {} as Contract<
    [projectId: string, threadId: string, sessionId: string],
    void
  >,
  'agent:generateSpec': {} as Contract<
    [projectId: string, threadId: string, request: SpecGenerationRequest],
    EngineeringSpecContent
  >,
  'agent:generateAudit': {} as Contract<
    [projectId: string, threadId: string, request: AuditGenerationRequest],
    AuditReport
  >,
  'agent:generateIndependentAudit': {} as Contract<
    [projectId: string, threadId: string, request: AuditGenerationRequest],
    { report: AuditReport; auditorThread: Thread }
  >,
  /** Stop the independent audit running on this coordinator thread. */
  'agent:stopIndependentAudit': {} as Contract<
    [projectId: string, coordinatorThreadId: string],
    void
  >,
  'agent:startFreshIndependentAudit': {} as Contract<
    [projectId: string, threadId: string, request: AuditGenerationRequest],
    { report: AuditReport; auditorThread: Thread }
  >,
  'agent:deleteIndependentAuditorThread': {} as Contract<
    [projectId: string, threadId: string],
    void
  >,
  'agent:ensureIndependentAuditorThread': {} as Contract<
    [projectId: string, threadId: string, settings: ThreadSettings],
    Thread
  >,
  'agent:ensureImplementationAuditorThread': {} as Contract<
    [projectId: string, coordinatorThreadId: string, settings: ThreadSettings],
    Thread
  >,
  'agent:ensureAssignmentAuditorThread': {} as Contract<
    [projectId: string, coordinatorThreadId: string, settings: ThreadSettings],
    Thread
  >,
  'agent:generateAssignmentAudit': {} as Contract<
    [projectId: string, coordinatorThreadId: string, settings: ThreadSettings],
    { report: AuditReport; auditorThread: Thread }
  >,
  /** `instructions` carries the user's own request when no Spec exists, so the
   *  Assignment is decomposed from the message that triggered it. The call answers
   *  as soon as the draft is either already there or building in the background;
   *  the outcome arrives as `assignment.ready` or `assignment.failed`. */
  'agent:generateAssignmentDraft': {} as Contract<
    [
      projectId: string,
      coordinatorThreadId: string,
      settings: ThreadSettings,
      instructions?: string
    ],
    AssignmentDraftStart
  >,
  /** Continue the failed draft's own session: the retry keeps its context. */
  'agent:retryAssignmentDraft': {} as Contract<
    [projectId: string, coordinatorThreadId: string],
    AssignmentDraftStart
  >,
  'agent:ensureAchievementScope': {} as Contract<
    [projectId: string, coordinatorThreadId: string],
    Thread
  >,
  'agent:ensureAchievementAuditorThread': {} as Contract<
    [projectId: string, coordinatorThreadId: string, settings: ThreadSettings],
    Thread
  >,
  'agent:generateAchievementAudit': {} as Contract<
    [projectId: string, coordinatorThreadId: string, settings: ThreadSettings],
    { report: AuditReport; auditorThread: Thread }
  >,
  'agent:submitAchievementAuditFeedback': {} as Contract<
    [
      projectId: string,
      coordinatorThreadId: string,
      reportId: string,
      reportVersion: number,
      notes: string
    ],
    Thread
  >,
  'agent:returnAchievementAuditToOffer': {} as Contract<
    [projectId: string, coordinatorThreadId: string],
    Thread
  >,
  'agent:submitAssignmentAuditFeedback': {} as Contract<
    [
      projectId: string,
      coordinatorThreadId: string,
      reportId: string,
      reportVersion: number,
      notes: string
    ],
    AssignmentPlan
  >,
  'agent:startAssignment': {} as Contract<
    [projectId: string, coordinatorThreadId: string],
    AssignmentPlan
  >,
  'agent:stopAssignment': {} as Contract<
    [projectId: string, coordinatorThreadId: string],
    AssignmentPlan
  >,
  'agent:resumeAssignment': {} as Contract<
    [projectId: string, coordinatorThreadId: string],
    AssignmentPlan
  >,
  'agent:listCommands': {} as Contract<
    [projectId: string, threadId: string, harnessId?: string],
    ScopedHarnessCommand[]
  >,
  'agent:listQuestions': {} as Contract<
    [projectId: string, threadId: string],
    PendingAgentQuestionRequest[]
  >,
  // The requests the threads this conversation dispatched are waiting on. The
  // cards are drawn here with the blocked thread's own ids, so an answer given in
  // this conversation settles that thread directly.
  'agent:listDelegatedAttention': {} as Contract<
    [projectId: string, threadId: string],
    DelegatedAttentionEntry[]
  >,
  'agent:updateQuestion': {} as Contract<
    [
      projectId: string,
      threadId: string,
      requestId: string,
      questionIndex: number,
      answers: string[],
      nextQuestionIndex?: number
    ],
    PendingAgentQuestionRequest | null
  >,
  'agent:updateSecretDraft': {} as Contract<
    [
      projectId: string,
      threadId: string,
      requestId: string,
      questionIndex: number,
      draft: AgentSecretDraft,
      nextQuestionIndex?: number
    ],
    PendingAgentQuestionRequest | null
  >,
  'agent:userActivity': {} as Contract<[], void>,
  'agent:listPermissions': {} as Contract<
    [projectId: string, threadId: string],
    PermissionRequest[]
  >,
  'agent:listProviders': {} as Contract<[projectId: string], ProviderCatalog[]>,
  'agent:refreshModelContext': {} as Contract<
    [projectId: string, harnessId: string, providerId: string, modelId: string, accountId?: string],
    Pick<ProviderCatalog['models'][number], 'contextWindow' | 'contextWindows'> | null
  >,
  'agent:listProviderSnapshot': {} as Contract<[projectId: string], ProviderCatalog[]>,
  'agent:refreshProviderCatalog': {} as Contract<
    [projectId: string, options?: ProviderCatalogRefreshOptions],
    ProviderCatalog[]
  >,
  'agent:refreshAccountUsage': {} as Contract<
    [overrides?: AgentAccountUsageOverrides],
    AgentAccountUsage[]
  >,
  /** Redeem one banked Codex rate-limit reset credit. Destructive: resets the
   *  account's active usage windows and consumes one banked credit. */
  'agent:activateBankedReset': {} as Contract<
    [projectId: string, threadId: string],
    AgentAccountUsage | null
  >,
  'agent:getHarnessAuthStatus': {} as Contract<
    [projectId: string, harnessId: string, accountId?: string],
    boolean | null
  >,
  'agent:listTools': {} as Contract<
    [
      projectId?: string,
      harnessId?: string,
      providerId?: string,
      modelId?: string,
      force?: boolean
    ],
    AgentToolCatalog
  >,
  'agent:listContextCapabilities': {} as Contract<
    [projectId: string, threadId: string, harnessId?: string],
    AgentContextCapabilities
  >,
  'agent:listArtifacts': {} as Contract<[projectId: string, threadId: string], AgentArtifact[]>,
  'agent:listProcesses': {} as Contract<
    [projectId: string, threadId: string],
    AgentRunningProcess[]
  >,
  'agent:killProcess': {} as Contract<[projectId: string, threadId: string, pid: number], void>,
  'agent:killThreadProcesses': {} as Contract<[projectId: string, threadId: string], void>,
  'agent:loadMessages': {} as Contract<
    [projectId: string, threadId: string, limit?: number],
    AgentMessage[]
  >,
  'agent:loadSessionMessages': {} as Contract<
    [projectId: string, threadId: string, sessionId: string],
    AgentMessage[]
  >,
  'agent:loadTemporaryChatMessages': {} as Contract<[temporaryChatId: string], AgentMessage[]>,
  'agent:replyPermission': {} as Contract<
    [projectId: string, requestId: string, reply: PermissionReply, alternative?: string],
    void
  >,
  'agent:listImageDescriptorErrors': {} as Contract<
    [projectId: string, threadId: string],
    ImageDescriptorErrorRequest[]
  >,
  'agent:replyImageDescriptor': {} as Contract<
    [
      projectId: string,
      threadId: string,
      requestId: string,
      action: ImageDescriptorReplyAction,
      selection?: AgentModelSelection,
      imagePath?: string
    ],
    void
  >,
  'agent:runCommand': {} as Contract<
    [projectId: string, threadId: string, commandId: string, args: string],
    void
  >,
  'agent:sendPrompt': {} as Contract<
    [
      projectId: string,
      threadId: string,
      settings: ThreadSettings,
      text: string,
      attachments: PromptAttachment[],
      specAction: SpecActionIntent | undefined,
      userMessageId: string,
      promptContext?: string,
      promptReferences?: PromptReference[],
      projectReferences?: PromptProjectReference[],
      presentation?: UserMessagePresentation,
      taskReferences?: PromptAssignmentTaskReference[]
    ],
    AgentMessage
  >,
  /**
   * Answer one conversation from inside the conversation that collected it.
   *
   * The words go to the thread that spoke them and are recorded in the open
   * conversation with the quote they answered, so a group chat reads as one
   * inbox. Returns the recorded user message.
   */
  'agent:replyToThread': {} as Contract<
    [
      fromProjectId: string,
      fromThreadId: string,
      target: {
        projectId: string
        threadId: string
        title: string
        speakerName: string
        messageId: string
        excerpt: string
      },
      text: string,
      attachments: PromptAttachment[]
    ],
    AgentMessage
  >,
  'agent:steerPrompt': {} as Contract<
    [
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
      planMode?: boolean
    ],
    { message: AgentMessage; held: boolean }
  >,
  'agent:sendTemporaryPrompt': {} as Contract<
    [
      projectId: string,
      threadId: string,
      temporaryChatId: string,
      settings: ThreadSettings,
      text: string,
      attachments: PromptAttachment[],
      references: PromptReference[],
      initialContext: string | undefined,
      userMessageId: string | undefined,
      displayText: string | undefined
    ],
    AgentMessage
  >,
  'agent:steerTemporaryPrompt': {} as Contract<
    [
      projectId: string,
      threadId: string,
      temporaryChatId: string,
      settings: ThreadSettings,
      text: string,
      attachments: PromptAttachment[],
      references: PromptReference[],
      userMessageId: string | undefined,
      displayText: string | undefined
    ],
    void
  >,
  'agent:closeTemporaryChat': {} as Contract<[temporaryChatId: string], void>,
  'agent:abortTemporaryChat': {} as Contract<
    [projectId: string, threadId: string, temporaryChatId: string],
    void
  >,
  'agent:getTemporaryChatStatus': {} as Contract<
    [temporaryChatId: string],
    { active: boolean; working?: boolean; expiresAt?: number }
  >,
  'agent:touchTemporaryChat': {} as Contract<
    [temporaryChatId: string],
    { active: boolean; expiresAt?: number }
  >,
  'agent:truncateMessages': {} as Contract<
    [projectId: string, threadId: string, messageId: string],
    AgentMessage[]
  >,
  /**
   * Delete history around a message. `down` keeps only the messages before it
   * (truncate semantics). `single` removes the message and its turn's work
   * trace, splicing earlier and later messages together. `up` removes the
   * message and everything before it, keeping later messages.
   */
  'agent:deleteMessages': {} as Contract<
    [projectId: string, threadId: string, messageId: string, mode: 'down' | 'single' | 'up'],
    AgentMessage[]
  >,
  /** Delete history around a message inside a temporary side chat. Same mode
   *  semantics as `agent:deleteMessages`; the isolated harness session is
   *  replaced so the removed span can never reappear. */
  'agent:deleteTemporaryMessages': {} as Contract<
    [
      projectId: string,
      threadId: string,
      temporaryChatId: string,
      messageId: string,
      mode: 'down' | 'single' | 'up'
    ],
    AgentMessage[]
  >,
  'agent:discardSteer': {} as Contract<
    [projectId: string, threadId: string, messageId: string],
    HeldSteerPayload | null
  >,
  'attachment:saveText': {} as Contract<
    [scope: AttachmentStorageScope, text: string, existingPath?: string],
    string
  >,
  /**
   * Retain a media link a drag carried as a real attachment file, and answer its
   * absolute path. A browser-page drag hands over the link and no file, so this
   * is what fetches those bytes; anything that is not image, video or audio is
   * refused with the reason rather than kept.
   */
  'attachment:retainRemote': {} as Contract<
    [scope: AttachmentStorageScope, source: string],
    string
  >,
  /**
   * Adopt everything the welcome composer staged before its chat existed: the
   * files move into the created chat's own scratch path and the moves come back
   * so the composer can repoint its attachment chips at them.
   */
  'attachment:adoptDraft': {} as Contract<[threadId: string], DraftAttachmentMove[]>,
  'heartbeat:list': {} as Contract<[], HeartbeatConfig[]>,
  'heartbeat:create': {} as Contract<
    [input: Omit<HeartbeatConfig, 'id' | 'lastRun'>],
    HeartbeatConfig
  >,
  'heartbeat:update': {} as Contract<
    [id: string, patch: Partial<Omit<HeartbeatConfig, 'id'>>],
    HeartbeatConfig
  >,
  'heartbeat:trigger': {} as Contract<[id: string], void>,
  'heartbeat:delete': {} as Contract<[id: string], boolean>,
  'heartbeat:toggle': {} as Contract<[id: string, enabled: boolean], HeartbeatConfig>,
  'note:get': {} as Contract<[projectId: string, threadId: string], ThreadNote | null>,
  'note:save': {} as Contract<[projectId: string, threadId: string, body: string], ThreadNote>,
  'note:delete': {} as Contract<[projectId: string, threadId: string], void>,
  /** Thread ids that currently have a note (renderer presence sync). */
  'note:list': {} as Contract<[], string[]>,
  /** Pending agent-scheduled wakes, so a thread row can badge its scheduled state. */
  'followUps:list': {} as Contract<[], import('../follow-up').FollowUpNotice[]>,
  /** Pause, resume or cancel one armed wake from the panel that lists it. */
  'followUps:update': {} as Contract<
    [id: string, action: import('../follow-up').FollowUpAction],
    void
  >,
  /** List sticky note tab metadata without loading every body into memory. */
  'sticky-note:list': {} as Contract<[], StickyNoteSummary[]>,
  'sticky-note:get': {} as Contract<[id: string], StickyNote | null>,
  'sticky-note:create': {} as Contract<[appearance: StickyNoteAppearance], StickyNote>,
  'sticky-note:update': {} as Contract<[id: string, appearance: StickyNoteAppearance], void>,
  'sticky-note:save': {} as Contract<[id: string, body: string], void>,
  'sticky-note:reorder': {} as Contract<[ids: string[]], void>,
  'sticky-note:delete': {} as Contract<[id: string], void>
}
