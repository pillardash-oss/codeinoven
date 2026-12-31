import type { IsolatedSessionHandle } from '../../drivers/isolated-session'
import type { CheckpointFile, ProjectFingerprint } from '../../git/change-tracking-service'
import type { PermissionDecisionResult } from '../../permissions/permission-policy'
import type { HarnessDriver, StructuredOutputRequest } from '../../drivers/driver.interface'
import type { AuxiliaryModelCandidate } from '../../drivers/driver.interface'
import type { ResolvedImageEntry } from '../../providers/image-descriptor-provider'
import type { AgentSecretResolution } from '../../utilities/agent-secret-service'
import type { AgentQuestionGatewayResolution } from '../../../lib/agent-question-request'
import type { UtilitySuggestionResolution } from '../../../lib/utility-suggestion'
import type { AgentMcpSignInResolution } from '../../../lib/mcp-sign-in'
import type {
  FileChangeSource,
  AgentMessage,
  AgentModelSelection,
  AgentPart,
  AgentQuestionResolution,
  AutoAnswerEntry,
  AutoAnswerKind,
  AutoAnswerOutcome,
  AssignmentPlan,
  AssignmentTask,
  EngineeringSpec,
  PendingAgentQuestionRequest,
  ImageDescriptorErrorRequest,
  MemoryCategory,
  MemoryPriority,
  MemoryScope,
  PermissionLevel,
  PermissionRequest,
  PromptAttachment,
  PromptAssignmentTaskReference,
  PromptProjectReference,
  PromptReference,
  ProviderCatalog,
  SpecActionIntent,
  UserMessagePresentation,
  ThreadStatus,
  Thread,
  ThreadSettings
} from '../../../lib/types'
import type { TurnStreamEvent } from '../turn-stream'
import type { HeldSteerPayload } from './chat-engine-held-steer-merge'

export interface PersistedProviderCatalog {
  schemaVersion: 4
  discoveredAt: number
  catalogs: ProviderCatalog[]
  /** Last-seen per-driver catalog-input fingerprints; drift invalidates the snapshot. */
  catalogFingerprints?: Record<string, string>
}

/**
 * Resolved user-assigned auxiliary model for one harness's background work.
 * `harnessId` and `settings` describe the harness that actually runs the
 * auxiliary session, which may differ from the harness the thread runs on.
 */
export interface AuxiliaryRoute {
  driver: HarnessDriver
  projectPath: string
  harnessId: string
  providerId: string
  modelId: string
  /** The single explicit candidate the disposable session must use. */
  candidates: AuxiliaryModelCandidate[]
  /** Harness-correct settings for the disposable auxiliary session. */
  settings: ThreadSettings
}

export interface AgentMemoryProposalInput {
  label: string
  content: string
  category: MemoryCategory
  priority: MemoryPriority
  /** The audiences/place the memory would apply to. */
  scopes: MemoryScope[]
  modelKeys?: string[]
}

export interface StructuredMemoryProposal {
  propose: boolean
  title: string
  content: string
  category: MemoryCategory
  priority: MemoryPriority
  scope: MemoryScope
}

export interface SessionInfo {
  sessionId: string
  projectId: string
  threadId: string
  projectPath: string
  permissionLevel: PermissionLevel
  driverId: string
  /** Credential container that owns this native session. */
  accountId?: string
  /** Oven selected when the active turn was dispatched. */
  activeTurnOvenId?: string
  activeTurnPlanMode?: boolean
  activeTurnId?: string
  /** Stable user message that starts the active provider turn. */
  activeTurnUserMessageId?: string
  /**
   * Who dispatched the active turn: `'user'` when the user typed it (or clicked
   * a workflow card that carries their notes), `'internal'` when the app
   * composed the prompt itself (a spec-contract continuation, an
   * incomplete-turn recovery, an audit rework, a question resume).
   *
   * The persisted record cannot answer this: a prompt that carries a
   * presentation is stored with the user role and origin so the transcript
   * reads naturally, whatever dispatched it.
   */
  activeTurnOrigin?: 'user' | 'internal'
  /** Last bound turn id for this session. Stream events emitted while
   *  `activeTurnId` is unbound (pre-registration setup, post-checkpoint
   *  teardown, silent continues) still carry this id so the durable trace log
   *  keeps them attached to a real turn instead of an unbindable empty tag. */
  lastTurnId?: string
  /** Composed request occupancy used only when the harness emits no native context usage. */
  estimatedContextUsed?: number
  /** Last real context occupancy reported for this session, used to checkpoint
   *  a turn before the harness can summarize it. */
  lastReportedContextUsed?: number
  /** Last context window the session reported, used as the checkpoint budget
   *  when the provider catalog carries no window for the selected model. */
  lastReportedContextWindow?: number
  /** True once this session's provider reported a real per-turn token usage
   *  total. Providers that report usage make the composed-send estimate
   *  (which measures only the composed text layers, never the harness
   *  transcript) both unnecessary and wildly wrong as a context signal, so
   *  the estimate fallback must stay disabled for them. */
  hasReportedTokenUsage?: boolean
  changedPaths?: Set<string>
  changeSources?: Map<string, FileChangeSource[]>
  rejectedChangeSources?: Map<string, Set<string>>
  /** Paths claimed by precise file-mutating tools this turn, path → last claimed ms. */
  preciseChangedPaths?: Map<string, number>
  /** Wall-clock ms of the last non-lifecycle harness event for this session.
   *  The silence watchdog bounds every "it is still working" exemption with
   *  it: a harness that stops reporting while it still claims to be busy is
   *  stale work, never proof of life, however long it stays registered. */
  lastWorkEventAt?: number
  /** Shell-like tool part ids currently in flight for the active turn. */
  openUnboundedTools?: Set<string>
  unboundedWindowToolIds?: Set<string>
  /** Whether this turn invoked a shell-like tool. Never authorizes a workspace-wide claim. */
  unboundedToolObserved?: boolean
  /** Paths the user saved through the in-app editor while this turn ran.
   *  These are the user's own edits   never attributed to the thread. */
  userTouchedPaths?: Set<string>
  /** In-flight reopen of a just-settled turn whose edits kept arriving. */
  pendingReopen?: Promise<void>
  /** Filesystem fingerprint taken when the first of those tools started. */
  unboundedWindowStart?: Promise<ProjectFingerprint | null>
  /** Window-close scans that must settle before the turn checkpoint is completed. */
  pendingWindowScans?: Set<Promise<void>>
  /** Per-tool pre-call content states captured for the turn journal. */
  toolJournalPreStates?: Map<
    string,
    Promise<{ paths: string[]; before: Map<string, CheckpointFile | null> }>
  >
  /** In-flight journal writes that must settle before the turn completes. */
  pendingJournalWrites?: Set<Promise<void>>
  /** Tool calls already reported to the turn journal this turn. */
  recordedToolJournalCalls?: Set<string>
  ephemeral?: boolean
}

export interface TemporaryChatSession {
  id: string
  kind: 'chat'
  projectId: string
  threadId: string
  projectPath: string
  driverId: string
  accountId?: string
  /** Provider the session's turns run against, for quota reads. */
  providerId?: string
  sessionId: string
  isolated?: IsolatedSessionHandle
  contextApplied: boolean
  inactivityMs: number
  expiresAt: number
  expiryTimer: ReturnType<typeof setTimeout>
}

/**
 * Presentation-safe user-message records for temporary chats   the in-memory
 * analog of the thread mirror's `persistOutboundMessage` rows. The harness
 * transcript only ever contains the full transport prompt, so without this
 * overlay the internal instruction leaks into the temporary chat UI (and into
 * converted threads). Display parts ride here; the echoed harness record under
 * the same ID demotes to `transportParts` when the transcript is loaded.
 */
/**
 * A steered user message held by the chat engine while the harness's active
 * turn still has a tool call in flight. The harness has NOT received it yet,
 * so the user can undo it. When the last in-flight tool ends the steer is
 * delivered mid-turn; when the whole turn idles first it is flushed as a
 * regular next-turn send. One record per active steer, keyed by session; a
 * second steer arriving while one is held folds into it (see
 * `chat-engine-held-steer-merge`) instead of replacing it.
 */
export interface HeldSteer {
  projectId: string
  /** Thread id (threads) or temporary chat id (temporary chats). */
  conversationId: string
  userMessageId: string
  kind: 'thread' | 'temporary'
  /** What the user put into this steer, so a later steer can fold into it. */
  payload: HeldSteerPayload
  /** Deliver the steer to the live turn now (tool window closed mid-turn). */
  deliverMidTurn: () => Promise<void>
  /** The turn ended before a delivery window opened   send as the next turn. */
  deliverAfterTurn: () => Promise<void>
  /** Drop the steer entirely: nothing ever reached the harness. */
  discard: () => Promise<void>
}

export interface TemporaryChatDisplayRecord {
  message: AgentMessage
  references: PromptReference[]
  /**
   * The exact prompt this turn handed the harness, when it is longer than the
   * displayed text (a side chat's "Explain" label, an internal instruction).
   *
   * Most drivers echo the user turn under the client message id and the
   * overlay matches on that id. A harness that numbers its own transcript
   * entries (pi's `pi-<session>-user-<n>`) echoes under an id nothing here can
   * predict, saying nothing about it. Only the transport text survives both
   * sides, so it is what an unmatched echo is recognised by, and a user turn
   * that matches nothing is internal transport that is never displayed.
   */
  transportText?: string
}

/** Every recorded turn, ordered oldest-first   one record per user turn, so
 *  later turns never erase the presentation-safe view of earlier ones. */
export interface TemporaryChatDisplayHistory {
  records: TemporaryChatDisplayRecord[]
  /** Recap of the kept conversation after a history deletion   consumed as
   *  the hidden context of the first send into the replacement session. */
  pendingContext?: string
}

export interface ActiveBrainstormSession {
  sessionId: string
  driver: HarnessDriver
  driverId: string
  projectPath: string
  isolated?: IsolatedSessionHandle
}

export interface TurnStreamCacheEntry {
  /** Byte offset of the stream log already consumed by this entry. */
  consumedBytes: number
  /** Every parsed stream event, in log order. */
  events: TurnStreamEvent[]
  /** Turn id of the last event that carried one. */
  latestTurnId: string
  /** Fold inputs the cached `folded` parts were built from. */
  foldKey: string | null
  folded: AgentPart[] | null
  /** Fold inputs the cached completed turns were built from. */
  completedKey: string | null
  /** Completed turns of the run in flight, oldest first: the turns a prompt
   *  closed without the transcript ever mirroring their work. Held so paging
   *  one of them never rescans the log. */
  completed: CompletedTurnFold[] | null
  /** Oldest prompt whose work this log must keep. A steer closes a turn but does
   *  not let the log forget it, so compaction retains every closed turn of the
   *  run plus the one in flight, and drops back to the newest turn once the
   *  mirror carries them. Null means "the newest turn only". */
  retainFromTs: number | null
}

/** One completed turn of a run in flight, folded out of the durable log. */
export interface CompletedTurnFold {
  /** Timestamp of the prompt that opened it. */
  startTs: number
  /** Timestamp of the prompt that closed it (the steer that interrupted it). */
  endTs: number
  /** Its trace entries, oldest to newest. */
  parts: AgentPart[]
}

export interface ActiveAssignmentDraftSession {
  sessionId: string
  driver: HarnessDriver
  driverId: string
  projectPath: string
  isolated?: IsolatedSessionHandle
}

export interface ActiveInitialSpecSession {
  sessionId: string
  threadSessionId: string
  driver: HarnessDriver
  projectPath: string
  isolated?: IsolatedSessionHandle
  startedAt: number
  attempt: number
}

export interface ActiveBrainstormConversationTurn {
  id: string
  userMessage: AgentMessage
  parts: AgentPart[]
  startedAt: number
}

export interface PendingSpecRevision {
  schemaVersion: 1
  projectId: string
  threadId: string
  sessionId: string
  specId: string
  baseVersion: number
  harnessId: string
  providerId: string
  modelId: string
  createdAt: number
}

export interface PendingPrdTurn {
  schemaVersion: 1
  projectId: string
  threadId: string
  sessionId: string
  harnessId: string
  providerId?: string
  modelId?: string
  createdAt: number
}

/**
 * An Assignment discussion turn whose submission is captured at turn end. A
 * turn that ends on user questions keeps the record, because the answers resume
 * the same logical turn and the task graph arrives with them.
 */
export interface PendingAssignmentTurn {
  schemaVersion: 1
  projectId: string
  threadId: string
  sessionId: string
  harnessId: string
  providerId?: string
  modelId?: string
  createdAt: number
}

export interface AssignmentApiCapability {
  role: 'coordinator' | 'worker'
  assignmentId: string
  threadId: string
  taskId?: string
}

export interface AssignmentWorkerContext {
  assignment: AssignmentPlan
  task: AssignmentTask
  worker: Thread
}

export interface AssignmentWorkerRoutingResult {
  directCoordinatorTasks: AssignmentTask[]
  routed: AssignmentWorkerContext[]
}

export interface ChildSessionInfo {
  projectId: string
  threadId: string
  projectPath: string
  driverId: string
  accountId?: string
  /** Root thread session whose watchdog must include this child's activity. */
  parentSessionId?: string
}

export interface PendingPermissionInfo {
  driverId: string
  /** Exact runtime instance that emitted the blocking request. */
  driver?: HarnessDriver
  session: SessionInfo
  request: PermissionRequest
  policy: PermissionDecisionResult
  resumeStatus: Extract<ThreadStatus, 'planning' | 'executing'>
  /**
   * The card's own deadline timer.
   *
   * A permission card is the one gate nothing can answer on the user's behalf:
   * the decision is theirs, and a wrong automatic approval is not recoverable.
   * So an unanswered card is refused on the same configurable timeout the
   * question and secret cards use, which lets the agent stop waiting and find
   * another way instead of parking the turn forever.
   */
  timer?: ReturnType<typeof setTimeout>
  /** When the untouched card closes, epoch ms. Absent while the user is active. */
  expiresAt?: number
  /**
   * Set for a request the app itself raised, not a harness.
   *
   * A browser upload is decided in the main process, so there is no harness call
   * to answer and no driver to notify: the card settles this promise, and the
   * caller that asked gets the decision back where it is waiting.
   */
  settleBrowserAction?: (approved: boolean, alternative?: string) => void
}

export interface PendingQuestionInfo {
  request: PendingAgentQuestionRequest
  driverId: string
  projectPath: string
  timeoutMs: number
  resolving: boolean
  resumeStatus: Extract<ThreadStatus, 'planning' | 'executing'>
  timer?: ReturnType<typeof setTimeout>
  resolution?: AgentQuestionResolution
  answers?: string[][]
  /**
   * The card arrived with a cross-instance transfer.
   *
   * Its provider dialog died with the departing instance, so there is no live
   * request to reply into: the answer continues the persisted session as a new
   * turn instead (see `resumeAfterInactiveQuestion`).
   */
  transferred?: boolean
  /**
   * What the move itself has to tell the resumed agent, carried until the answer
   * finally resumes the session (the worker roster a transfer hands over).
   */
  transferNote?: string
  /**
   * Set for an app-owned `cio_ask_user` request. The gateway tool call that
   * asked is still open, so the user's answers settle it here instead of going
   * through a harness.
   */
  settleAgentQuestion?: (resolution: AgentQuestionGatewayResolution) => void
  /** The gateway question card was answered, dismissed, or timed out. */
  resumeAgentQuestionAfterSettlement?: boolean
  /**
   * Set for an app-owned `cio_ask_secret` request. The gateway tool call that
   * asked is still open, so it settles here instead of being answered through a
   * harness: the values never travel to a driver.
   */
  settleSecret?: (resolution: AgentSecretResolution) => void
  /** The secret card was explicitly answered, dismissed, or timed out. */
  resumeSecretAfterSettlement?: boolean
  /**
   * Set for an app-owned `cio_util_suggest` request. The gateway tool call that
   * proposed the capability is still open, so the user's decision settles here
   * instead of being answered through a harness: only the gateway installs, and
   * only after this reports "accepted".
   */
  settleUtilitySuggestion?: (resolution: UtilitySuggestionResolution) => void
  /** The suggestion card was answered, dismissed, or timed out. */
  resumeUtilitySuggestionAfterSettlement?: boolean
  /**
   * Set for an app-owned MCP sign-in card. The gateway connection that hit the
   * server's OAuth refusal is still open, so the user's answer settles here
   * instead of travelling to a harness: the grant itself is written by the
   * shared OAuth service, and the gateway retries once it reports a sign-in.
   */
  settleMcpSignIn?: (resolution: AgentMcpSignInResolution) => void
}

/**
 * One gate the engine resolved without the user, reported to the attention
 * recorder so the app can tell the user what it answered on their behalf.
 */
export interface AutoAnswerReport {
  /** Provider request id; unique per gate. */
  id: string
  kind: AutoAnswerKind
  outcome: AutoAnswerOutcome
  projectId: string
  threadId: string
  /** The prompt(s), the options offered, and what was chosen. */
  entries: AutoAnswerEntry[]
  /** Epoch ms the gate settled. */
  at: number
}

/** How the user resolved a failed image-descriptor call. */
export type ImageDescriptorUserDecision =
  | { action: 'retry'; selection?: AgentModelSelection }
  | { action: 'pick_image'; entry: ResolvedImageEntry }
  | { action: 'ignore' }

/** A blocked image-descriptor tool call awaiting a user decision. */
export interface PendingImageDescriptorDecision {
  sessionId: string
  projectId: string
  threadId: string
  request: ImageDescriptorErrorRequest
  resolve: (decision: ImageDescriptorUserDecision) => void
  /** Thread status to restore once the decision resolves. */
  resumeStatus: Extract<ThreadStatus, 'planning' | 'executing'>
  timer?: ReturnType<typeof setTimeout>
}

/**
 * One live image-descriptor vision session.
 *
 * The descriptor runs in a disposable session of its own, so nothing else in
 * the engine would reach it once the turn that asked for a description is
 * stopped, rejected, or finishes without answering. Recording it here is what
 * lets a stop cancel the provider request instead of leaving it streaming (and
 * billing) in the background after the turn is gone.
 */
export interface ImageDescriptorSessionRecord {
  /** The disposable session the vision call runs in. */
  sessionId: string
  /** The session whose turn (or gateway tool call) asked for the description. */
  parentSessionId: string
  projectId: string
  threadId: string
  projectPath: string
  driverId: string
  accountId?: string
  isolated?: IsolatedSessionHandle
}

export interface SessionCompletionWaiter {
  active: boolean
  structuredOutput?: unknown
  resolve: (structuredOutput: unknown | undefined) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
  /** Re-arm the inactivity deadline so slow-but-active sessions are not killed. */
  refresh: () => void
}

export interface QueuedCoordinatorHandoff {
  schemaVersion: 1
  id: string
  projectId: string
  threadId: string
  settings: ThreadSettings
  text: string
  attachments: PromptAttachment[]
  specAction?: SpecActionIntent
  promptContext?: string
  promptReferences: PromptReference[]
  projectReferences: PromptProjectReference[]
  presentation?: UserMessagePresentation
  taskReferences: PromptAssignmentTaskReference[]
  createdAt: number
}

export interface CoordinatorHandoffQueue {
  schemaVersion: 1
  projectId: string
  threadId: string
  items: QueuedCoordinatorHandoff[]
}

export interface PendingInitialSpecGeneration {
  schemaVersion: 1
  generationVersion: number
  projectId: string
  threadId: string
  sessionId: string
  source: string
  settings: ThreadSettings
  state: 'pending' | 'generating' | 'failed'
  attempts: number
  createdAt: number
  updatedAt: number
  error?: string
  repairArtifactPath?: string
  brainstormId?: string
  brainstormVersion?: number
  brainstormInputHash?: string
  prdId?: string
  prdVersion?: number
  prdInputHash?: string
  /**
   * When true, the generation source is explicit (e.g. a Brainstorm document) and the
   * engine must not try to read a spec submission from the planning session. Brainstorm
   * derived specs always generate fresh; consulting the planning session there just
   * produces a misleading "invalid JSON" recovery log.
   */
  skipSubmittedRead?: boolean
}

export type SpecGenerationFormatMode = 'structured' | 'json' | 'domain'

/**
 * Authoritative source for one Assignment decomposition. An approved
 * specification wins whenever it exists; otherwise the thread conversation
 * (the user's own message) is the scope, so an Assignment never requires a
 * specification to be generated first.
 */
export type AssignmentGenerationSource =
  { kind: 'spec'; spec: EngineeringSpec } | { kind: 'conversation' }

export interface SpecGenerationLesson {
  code: string
  instruction: string
  observations: number
  lastObservedAt: number
}

export interface SpecGenerationMemory {
  schemaVersion: 1
  harnessId: string
  providerId: string
  modelId: string
  lessons: SpecGenerationLesson[]
  updatedAt: number
}

export interface RejectedSpecArtifact {
  schemaVersion: 1
  generationVersion: number
  projectId: string
  threadId: string
  attempt: number
  format: SpecGenerationFormatMode
  harnessId: string
  providerId: string
  modelId: string
  diagnostic: string
  rejectedOutput: string
  createdAt: number
}

export interface AssignmentAuditRepairManifest {
  schemaVersion: 1
  status: 'invalid' | 'valid'
  projectId: string
  threadId: string
  assignmentId: string
  /** Absent for a spec-less Assignment whose audit has no specification. */
  specId?: string
  specVersion?: number
  runId: string
  attempt: number
  attemptPath: string
  errors: string[]
  previousErrors?: string[]
  updatedAt: number
}

export interface PersistedAuditAttempt {
  relativePath: string
  artifactPath: string
}

/** Which audit owns a progress log. */
export type AuditProgressKind = 'independent' | 'assignment'

/**
 * One finished tool call of an audit turn, written while the turn streamed.
 *
 * This is the audit's position record: the mirror only holds a whole message
 * once it is finalized, so a death mid-turn otherwise leaves nothing that says
 * which checks had already run.
 */
export interface AuditProgressStep {
  kind: 'step'
  at: number
  tool: string
  /** Harness-agnostic action phrase ("Read a file"), never a raw tool id. */
  action: string
  subject: string
  status: 'completed' | 'error' | 'aborted'
}

/** The first line of a progress log, naming the run it belongs to. */
export interface AuditProgressHeader {
  kind: 'run'
  runId: string
  auditKind: AuditProgressKind
  threadId: string
  startedAt: number
}

/** A progress log read back from disk, as a resume prompt consumes it. */
export interface AuditProgressSummary {
  runId: string
  auditKind: AuditProgressKind
  startedAt: number
  steps: Omit<AuditProgressStep, 'kind'>[]
  /** Where the log lives, so the prompt can point at the whole record. */
  artifactPath: string
}

/** In-memory state of the run currently recording its own progress. */
export interface ActiveAuditProgressRun {
  projectId: string
  coordinatorThreadId: string
  threadId: string
  runId: string
  auditKind: AuditProgressKind
  /** Tool part ids already written, so a repeated status update is not a step. */
  recordedPartIds: Set<string>
  steps: number
}
export interface VirtualTaskOptions {
  /**
   * Run in a disposable driver session instead of a normal one, for tasks that
   * must not appear among the user's own harness sessions.
   */
  isolateOpenCode?: boolean
  readOnly?: boolean
  systemPrompt?: string
  allowedTools?: string[]
  structuredOutput?: StructuredOutputRequest
  /**
   * Prompt-only drivers cannot enforce `structuredOutput`. Give those drivers
   * a bounded in-session correction path while preserving native schema output
   * for drivers that support it.
   */
  textOutputFallback?: {
    accepts(response: AgentMessage): boolean
    repairPrompt(response: AgentMessage, attempt: number): string
  }
}
