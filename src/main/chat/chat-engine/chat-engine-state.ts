import { HarnessIdleLedger } from './chat-engine-harness-idle'
import { createWorkQueue } from '../../../lib/bounded-work'
import type { HistoryHandoffSummary } from './chat-engine-message-text'
import type { CapacityContinueState } from './chat-engine-capacity-continue'
import type { Server } from 'http'
import { BrainstormAlignmentNotes } from '../brainstorm-alignment-notes'
import { AssistantAuthoringCheckpoints } from '../assistant-authoring-checkpoints'
import { RepositoryService } from '../../git/repository-service'
import { ProjectFilesService } from '../../editor/project-files-service'
import { ProjectManager } from '../../../lib/engines/project-manager'
import { SpecEngine } from '../../../lib/engines/spec-engine'
import { AuditEngine } from '../../../lib/engines/audit-engine'
import { AssignmentEngine } from '../../../lib/engines/assignment-engine'
import { PrdEngine } from '../../../lib/engines/prd-engine'
import { EngineeringLifecycleEngine } from '../../../lib/engines/engineering-lifecycle-engine'
import { OvenChat } from '../../ovens/oven-chat'
import type { OvenUtilityRelays } from '../../ovens/oven-utility-relay'
import { MemoryService } from '../memory-service'
import { PromptAssembler } from '../prompt-assembler'
import type { AcpAgent } from '../../../lib/acp'
import type { HarnessDriver, PreparedUtilityRuntime } from '../../drivers/driver.interface'
import { HarnessUsageRepo } from '../../database/repositories/harness-usage-repo'
import { AssistantRepo } from '../../database/repositories/assistant-repo'
import type { TypesafeDecisionService } from '../../typesafe/typesafe-decision-service'
import type { RetrySchedulerService } from '../../system/retry-scheduler-service'
import type { ConnectivitySource } from '../../system/connectivity-service'
import { WorkflowOwnershipService } from '../../system/workflow-ownership-service'
import { SecretsService } from '../../secrets/secrets-service'
import { UtilityRuntimeService } from '../../utilities/utility-runtime-service'
import { UtilityRegistryService } from '../../utilities/utility-registry-service'
import { AgentSecretService } from '../../utilities/agent-secret-service'
import { CapabilityDiscoveryService } from '../../agents/capability-discovery-service'
import { McpConnectionTestService } from '../../utilities/mcp-connection-test-service'
import { McpOAuthService } from '../../utilities/mcp-oauth/mcp-oauth-service'
import { BaseUrlProviderService } from '../../providers/base-url-provider-service'
import { HarnessAccountRegistry } from '../../providers/harness-account-registry'
import { AgentProcessService } from '../../agents/agent-process-service'
import { UtilityOrchestrationService } from '../../utilities/utility-orchestration-service'
import type { UtilityTurnGateway } from '../../utilities/utility-orchestration-service'
import type {
  AgentEvent,
  AgentMessage,
  AgentSubagentActivity,
  AgentToolCatalog,
  AssignmentPlan,
  AuditReport,
  BrainstormDocument,
  BrainstormEntryChoice,
  PrdDocument,
  EngineeringSpec,
  ProviderCatalog,
  ThreadStatus,
  Thread,
  ThreadTransferResult,
  ThinkingLevel,
  AssistantAgents,
  AgentModelSelection
} from '../../../lib/types'
import { OpenUsageClient } from '../../usage/openusage-client'
import { CustomProviderUsageClient } from '../../providers/custom-provider-usage-client'
import { BrainstormEngine } from '../../../lib/engines/brainstorm-engine'
import { GeneratedArtifactService } from '../generated-artifact-service'
import { GenerationClock } from '../../../lib/usage-rate'
import type {
  ActiveAssignmentDraftSession,
  ActiveAuditProgressRun,
  ActiveBrainstormConversationTurn,
  ActiveBrainstormSession,
  ActiveInitialSpecSession,
  AssignmentApiCapability,
  ChildSessionInfo,
  AutoAnswerReport,
  HeldSteer,
  ImageDescriptorSessionRecord,
  PendingImageDescriptorDecision,
  PendingAssignmentTurn,
  PendingMemoryDecision,
  PendingPermissionInfo,
  PendingPrdTurn,
  PendingSpecRevision,
  PersistedProviderCatalog,
  SessionCompletionWaiter,
  TemporaryChatDisplayHistory,
  TemporaryChatSession,
  TurnStreamCacheEntry
} from './chat-engine-types'
import type { UserTerminalWindow } from '../chat-engine'

import type { ChatEngine } from '../chat-engine'

/** Every field a ChatEngine owns, so the engine itself is only API and wiring. */
export class ChatEngineState {
  constructor(private readonly host: ChatEngine) {}

  ovenChat!: OvenChat

  /**
   * The relays that carry an Oven turn's app-bound gateway calls back here.
   *
   * One relay per live Oven turn, owned here so app quit can retire them all:
   * a relay left behind keeps the host holding a dead turn's capability.
   */
  ovenUtilityRelays: OvenUtilityRelays | null = null

  readonly catalogProbeQueue = createWorkQueue(2)

  /** Managed-account drivers are lazy and isolated by credential container. */
  accountDrivers = new Map<string, HarnessDriver>()

  readonly openUsage = new OpenUsageClient()

  readonly customProviderUsage = new CustomProviderUsageClient()

  /**
   * Builds the driver for one configured ACP agent. ACP agents are the user's
   * own records, so their drivers are created on demand instead of coming from
   * the harness registry's factory table.
   */
  acpDriverFactory: ((agent: AcpAgent) => HarnessDriver) | null = null

  /** Which OpenCode transport `drivers.get('opencode')` currently holds. */
  openCodeDriverIsV2 = false

  /**
   * A transport swap that could not run yet because a turn owns the harness.
   * The swap is retried on the next idle signal and on the next acquisition
   * instead of being dropped, so a completed probe always converges.
   */
  openCodeHarnessSwapPending = false

  childSessionOwners = new Map<string, ChildSessionInfo>()

  childCaptureTasks = new Map<string, Promise<AgentMessage[]>>()

  /** Sub-agent usage events already written in this process, so a repeated
   *  sweep records each worker turn once without re-reading it from the ledger. */
  readonly recordedSubagentUsageIds = new Set<string>()

  /** Latest provider lifecycle status reported for each child session id, so
   *  transcript loads can tell an in-flight worker (transcript not flushed
   *  yet) from a genuinely unknown session. */
  childSessionActivityStatuses = new Map<string, AgentSubagentActivity['status']>()

  pendingPermissions = new Map<string, PendingPermissionInfo>()

  /** Memoized attachment allowlist per chat thread id. Invalidated whenever a
   *  user message is persisted (attachments may have changed) and dropped when
   *  the thread is deleted, avoiding a full message-record scan on every
   *  permission request. Rebuilt lazily on first access. */
  chatAttachmentAllowlists = new Map<string, string[]>()

  /**
   * Absolute POSIX paths each live session created itself, fed from the tool
   * parts every harness already streams. Auto Review reads this so an agent can
   * remove its own throwaway file, wherever it wrote it, without a card.
   * Dropped with the session.
   */
  agentCreatedFiles = new Map<string, Set<string>>()

  /**
   * Creation targets of tool calls seen before they ran, keyed by
   * `<sessionId>:<callId>`, holding only the targets that did not exist yet.
   * The check is made while the call is still running, because afterwards the
   * file exists either way and an overwrite would look like a creation.
   */
  pendingToolCreations = new Map<string, string[]>()

  pendingImageDescriptorDecisions = new Map<string, PendingImageDescriptorDecision>()

  /**
   * The vision model the user last chose on a vision card, keyed by
   * `<projectId>:<threadId>`. The answer is recorded here the moment it is
   * given, so the next descriptor request in this conversation and any card
   * still in flight use the model the user actually picked instead of falling
   * back to the default while the thread settings write catches up (or after it
   * is replaced by an older copy of the thread's settings).
   */
  imageDescriptorSelections = new Map<string, AgentModelSelection>()

  /**
   * The disposable vision sessions the image descriptor is running right now,
   * keyed by their own session id. A stop or a rejected permission cancels the
   * work through these records, because a descriptor session belongs to no
   * other unit and would otherwise keep streaming after its turn is gone.
   */
  imageDescriptorSessions = new Map<string, ImageDescriptorSessionRecord>()

  /**
   * Parent sessions whose image-descriptor work was cancelled by a stop or a
   * rejected permission. The descriptor checks this before every attempt so a
   * cancelled turn never opens another disposable vision session; each run
   * drops its own entry as it unwinds.
   */
  cancelledImageDescriptorSessions = new Set<string>()

  completionWaiters = new Map<string, SessionCompletionWaiter>()

  pendingMemoryDecisions = new Map<string, PendingMemoryDecision>()

  /** Number of automatic Mermaid correction prompts already issued for the active turn. */
  mermaidRepairAttempts = new Map<string, number>()

  /** One automatic utility-search nudge per active turn, per session. */
  searchNudgeAttempts = new Map<string, number>()

  /**
   * Sessions that rendered an inline artifact during the live turn.
   *
   * The visual-deliverable guard needs one fact the transcript cannot fake
   * reliably: did this turn actually publish an asset? The render executor owns
   * that fact, so it records it here and the guard reads it instead of guessing
   * from prose. Cleared for a session when a new user turn starts.
   */
  artifactRenderedSessions = new Set<string>()

  /** One visual-deliverable correction round per user prompt, per session. */
  visualDeliverableNudges = new Map<string, number>()

  /**
   * One app-issued task-list reconcile turn per user prompt, per session. The
   * guard fires when a turn settles while the list it published still shows
   * unfinished work, so the app's task card never freezes mid-run. Resetting
   * only on a genuine user prompt (like the other nudges) is what caps it at
   * one extra turn and keeps it from looping.
   */
  todoReconcileAttempts = new Map<string, number>()

  /**
   * Sessions whose live turn is the app-issued task-list reconcile prompt.
   *
   * A harness that reconciles inside its own turn reports the answer itself (see
   * `capabilities.reportsTaskReconcileAnswer`), but every other harness answers
   * this one in a turn the engine issues, so the engine already knows where the
   * exchange starts: its own prompt. Consumed at finalization and cleared by the
   * next user prompt, exactly like the attempt budget above.
   */
  taskReconcileTurns = new Set<string>()

  /**
   * The user prompt whose answer the app already announced, per thread.
   *
   * A settle only interrupts the reader once per prompt: a harness that ends a
   * turn and then continues it with its own internal instruction (pi's task-list
   * reconcile) settles the same prompt twice, and the second settle is the same
   * answer. Kept per thread rather than per session because a thread's prompt is
   * what the user is waiting on. See `completionAnnouncement`.
   */
  announcedCompletionPrompts = new Map<string, string>()

  /** Latest high-frequency stream mutations waiting for the next renderer frame. */
  /** Parsed stream-log state per thread so a reopen only parses appended bytes. */
  turnStreamCache = new Map<string, TurnStreamCacheEntry>()

  /** Thread streams being rewritten right now, so a burst of loads schedules one. */
  readonly compactingTurnStreams = new Set<string>()

  /** Streams whose thread was deleted, so a late fire-and-forget append cannot
   *  recreate the file the deletion just removed. */
  readonly deletedTurnStreams = new Set<string>()

  pendingStreamBroadcasts = new Map<string, AgentEvent>()

  streamBroadcastTimer: ReturnType<typeof setTimeout> | null = null

  /** Number of hidden continuations issued after a turn ended without a final response. */
  incompleteTurnRecoveryAttempts = new Map<string, number>()

  /**
   * Automatic "Continue" recovery for a provider that answered "model at
   * capacity", keyed by session (see `ChatEngineCapacityContinue`). The budget
   * is consecutive: a successful answer, a user prompt, or a session teardown
   * clears it.
   */
  capacityContinues = new Map<string, CapacityContinueState>()

  /**
   * Threads whose assistant model fallback resume is in flight, keyed
   * `projectId:threadId`. The same provider failure is reported more than once
   * (the session event, the idle finalization, the rejected send), and a second
   * fallback armed while one is resuming would read the model the first one
   * just wrote and skip a candidate.
   */
  assistantFallbackResumes = new Set<string>()

  /** Per-project user-terminal activity: while the user is typing commands in
   *  an in-app terminal, an open fingerprint window (one per terminal worktree
   *  root) records what their shell moved, so those edits are never swept into
   *  a concurrent agent turn's bash-window diff or final checkpoint. */
  userTerminalWindows = new Map<string, Map<string, UserTerminalWindow>>()

  /** Harness sessions implementing an approved specification until its contract is fulfilled. */
  engineeringImplementationSessions = new Set<string>()

  temporaryChats = new Map<string, TemporaryChatSession>()

  temporaryChatDisplayMessages = new Map<string, TemporaryChatDisplayHistory>()

  initialSpecTasks = new Map<string, Promise<EngineeringSpec | null>>()

  activeInitialSpecSessions = new Map<string, ActiveInitialSpecSession>()

  userAbortedInitialSpecOperations = new Set<string>()

  /** Threads currently running the independent audit half of Achievement. */
  activeLoopRuns = new Set<string>()

  /** One durable auditor run per Assignment; concurrent callers join the same result. */
  activeAssignmentAuditRuns = new Map<
    string,
    Promise<{ report: AuditReport; auditorThread: Thread }>
  >()

  /** One durable auditor run per ordinary Engineering thread. */
  activeImplementationAuditRuns = new Map<
    string,
    Promise<{ report: AuditReport; auditorThread: Thread }>
  >()

  activeImplementationAuditorEnsures = new Map<string, Promise<Thread>>()

  /** One independent (spec-less) auditor run per thread. */
  activeIndependentAuditRuns = new Map<
    string,
    Promise<{ report: AuditReport; auditorThread: Thread }>
  >()

  activeIndependentAuditorEnsures = new Map<string, Promise<Thread>>()

  /**
   * Independent audit runs the user stopped, keyed by coordinator thread, with
   * the time the stop was requested. The run consumes its own request; the
   * timestamp keeps an old request from cancelling the next audit.
   */
  stoppedIndependentAuditRuns = new Map<string, number>()

  /** Assignment audits explicitly cancelled by Stop; late provider output must be ignored. */
  stoppedAssignmentAuditRuns = new Set<string>()

  /** Sessions owned by stopped Assignments stay quarantined until an explicit Resume. */
  stoppedAssignmentSessions = new Set<string>()

  /**
   * Audit runs currently recording their own progress, keyed by auditor thread.
   * The entry exists only while an audit turn runs; the durable record is the
   * JSONL log the unit appends to, which outlives a crash.
   */
  readonly auditProgressRuns = new Map<string, ActiveAuditProgressRun>()

  /** Consecutive no-op coordinator continuations per Assignment (stall guard). */
  assignmentContinuationStalls = new Map<string, number>()

  /** Concurrent late-Assignment requests for one coordinator share one model run. */
  activeAssignmentDraftRuns = new Map<string, Promise<AssignmentPlan>>()

  /**
   * Bumped whenever an Assignment draft's authority changes hands: an agent
   * authored the content, the user stopped the run, or a newer formulation
   * started. A background run compares the value it captured when it began, so a
   * result that arrives after its authority was revoked is discarded instead of
   * overwriting the draft the thread actually shows.
   */
  assignmentDraftRevisions = new Map<string, number>()

  /** The killable driver session currently drafting an Assignment, so Stop/Esc can reach it. */
  activeAssignmentDraftSessions = new Map<string, ActiveAssignmentDraftSession>()

  /**
   * The live session of a draft run that failed terminally.
   *
   * A retry continues this exact session instead of starting a fresh model run,
   * so the agent keeps the context it already built. The entry is disposed on
   * retry, on success, on a harness change, on Stop and at shutdown.
   */
  preservedAssignmentDraftSessions = new Map<string, ActiveAssignmentDraftSession>()

  /**
   * Why a draft run's last answer was rejected.
   *
   * A retry continues the failed session, so the model still has to be told what
   * the validator refused about its previous answer; without this the same graph
   * comes back and the same issues fail it again. Cleared when a draft lands.
   */
  assignmentDraftFailures = new Map<string, string>()

  /** Parent-thread session a draft run reports its card into, so it stays live. */
  assignmentDraftParentSessions = new Map<string, string>()

  /** When the current draft run started, so its card keeps one honest start time. */
  assignmentDraftStartedAt = new Map<string, number>()

  /**
   * Coordinators whose finished Assignment draft must be signed off and started
   * automatically, keyed by `${projectId}:${threadId}`.
   *
   * The user chose immediate implementation through the question card (or stated
   * it plainly), so the draft is held only until it exists and the coordinator is
   * idle enough to begin a fresh implementation session.
   */
  autoImplementAssignmentThreads = new Set<string>()

  userAbortedAssignmentDraftOperations = new Set<string>()

  activeAchievementAuditorEnsures = new Map<string, Promise<Thread>>()

  activeAchievementAuditRuns = new Map<
    string,
    Promise<{ report: AuditReport; auditorThread: Thread }>
  >()

  /** Provider/model combinations that rejected JSON-schema output during this app run. */
  unsupportedStructuredOutputModels = new Set<string>()

  activeBrainstormOperations = new Set<string>()

  /** In-flight Brainstorm finalizations keyed by `projectId:threadId`. A repeat
   *  finalize for the same thread reuses the running promise instead of throwing
   *  a misleading "already updating this Brainstorm" while the spec is still
   *  being generated after the finalize. */
  activeBrainstormFinalizes = new Map<string, Promise<EngineeringSpec | BrainstormDocument>>()

  activeBrainstormSessions = new Map<string, ActiveBrainstormSession>()

  activeBrainstormConversationTurns = new Map<string, ActiveBrainstormConversationTurn>()

  userAbortedBrainstormOperations = new Set<string>()

  activeBrainstormEntryOperations = new Map<
    string,
    {
      choice: BrainstormEntryChoice
      promise: Promise<BrainstormDocument | EngineeringSpec | null>
    }
  >()

  pendingSpecRevisions = new Map<string, PendingSpecRevision>()

  /**
   * A conversational PRD turn. The agent either submits the document or asks the
   * user product questions, so the submission is captured only when the turn
   * finally ends without waiting for the user and without an error.
   */
  pendingPrdTurns = new Map<string, PendingPrdTurn>()

  prdTurnTasks = new Map<string, Promise<PrdDocument | null>>()

  /**
   * A conversational Assignment turn. The agent either submits the task graph
   * or interviews the user about the pieces the source does not settle, so the
   * submission is captured only when the turn finally ends without waiting for
   * the user and without an error.
   */
  pendingAssignmentTurns = new Map<string, PendingAssignmentTurn>()

  assignmentTurnTasks = new Map<string, Promise<AssignmentPlan | null>>()

  pendingBrainstormTurns = new Map<
    string,
    { brainstormId?: string; version?: number; note: string }
  >()

  brainstormAlignmentNotes!: BrainstormAlignmentNotes

  /**
   * The app-owned Getting started checkpoints. One assistant keeps one, and it is
   * re-injected into every authoring turn beside the answers the user already
   * submitted, so the interview survives a model or harness switch mid-way.
   */
  assistantAuthoringCheckpoints!: AssistantAuthoringCheckpoints

  /** Sessions currently running an explicit context compaction. */
  activeCompactions = new Set<string>()

  /** A mid-turn checkpoint the app claimed and will continue on a successor. */
  pendingTurnCheckpoints = new Map<
    string,
    { reason: string; resume: boolean; tokensBefore?: number; requestedAt: number }
  >()

  /**
   * Last provider/model each harness session was successfully dispatched
   * under, plus the thinking level the turn started with. A later model
   * switch on a reused native session is detectable without a per-turn mirror
   * read; the mirror backfills the first turn after an app restart. The
   * thinking level rides along so turn completion stamps what the turn
   * actually ran with   never the composer's mid-turn changes.
   */
  readonly sessionModelIds = new Map<
    string,
    { providerId: string; modelId: string; thinkingLevel?: ThinkingLevel }
  >()

  specRevisionTasks = new Map<string, Promise<EngineeringSpec | null>>()

  /** Fresh sessions prepared for the approved-spec implementation handoff.
   * The renderer and send path both call ensureSession; retain the new id so
   * that handshake rotates exactly once. */
  preparedImplementationSessions = new Set<string>()

  /** Provider sessions that have carried engineering planning instructions.
   * They must not cross the approval boundary into implementation. */
  planningSessions = new Set<string>()

  sessionIdleFinalizations = new Map<string, Promise<void>>()

  sessionIdleFinalizationWaiters = new Map<
    string,
    { resolve: () => void; reject: (error: unknown) => void }[]
  >()

  /** Sessions the user intentionally stopped (esc+esc / cancel / permission
   * reject). Their turns must finalize as `interrupted`, never as `failed`, so
   * the sidebar never shows an error badge for a deliberate stop. */
  userAbortedSessions = new Set<string>()

  /** Provider user-message echoes that must never enter renderer streaming state. */
  outboundMessageIdsBySession = new Map<string, Set<string>>()

  projectManager!: ProjectManager

  threadTransferPreflight:
    ((projectId: string, threadId: string) => Promise<ThreadTransferResult>) | null = null

  workflowOwnership!: WorkflowOwnershipService

  specEngine!: SpecEngine

  brainstormEngine!: BrainstormEngine

  prdEngine!: PrdEngine

  engineeringLifecycleEngine!: EngineeringLifecycleEngine

  auditEngine!: AuditEngine

  assignmentEngine!: AssignmentEngine

  assignmentApiServer: Server | null = null

  assignmentApiBaseUrl = ''

  readonly assignmentApiCapabilities = new Map<string, AssignmentApiCapability>()

  /** Per-Assignment request tails prevent stale whole-plan snapshots from overwriting each other. */
  readonly assignmentApiQueues = new Map<string, Promise<void>>()

  /** Serializes durable child-to-coordinator queue reads and writes per Sr. Engineer thread. */
  readonly coordinatorHandoffQueueLocks = new Map<string, Promise<void>>()

  /**
   * Serializes the delegated-report queue's reads and writes per parent thread,
   * so ten pawns finishing together cannot overwrite each other's report.
   */
  readonly delegationReportQueueLocks = new Map<string, Promise<void>>()

  /**
   * One in-flight delivery per parent thread. It resolves to whether the drain
   * delivered a batch, so an idle signal can tell "the parent was woken with
   * news" from "nothing was waiting".
   */
  readonly delegationReportDrains = new Map<string, Promise<boolean>>()

  /**
   * Prevents concurrent idle signals from dispatching the same queued handoff
   * twice. It resolves to whether that drain delivered a handoff, so the idle
   * finalization can tell a delivered handoff from an empty queue.
   */
  readonly coordinatorHandoffDrains = new Map<string, Promise<boolean>>()

  /** Identifies the one queued handoff currently being delivered through sendPrompt. */
  readonly dispatchingCoordinatorHandoffIds = new Set<string>()

  /**
   * In-flight turn starts per thread, settled once the dispatch has bound its
   * session and handed the prompt to the driver. A steer that arrives while a
   * thread is still starting its first turn (or rotating its session) waits
   * for this start instead of racing session creation with no session id yet.
   */
  readonly pendingThreadSendStarts = new Map<string, Set<Promise<void>>>()

  memoryService!: MemoryService

  providerCache = new Map<string, ProviderCatalog[]>()

  sharedProviderCatalog: PersistedProviderCatalog | null = null

  providerDiscovery: Promise<ProviderCatalog[]> | null = null

  /**
   * Last-seen provider-catalog input fingerprints per driver (drivers that
   * implement `providerCatalogFingerprint`). A drift between the recorded
   * value and a freshly computed one invalidates the shared catalog cache  
   * e.g. the user connecting or logging out of a pi provider while the 1h TTL
   * cache would otherwise keep serving the stale model list.
   */
  catalogFingerprints = new Map<string, string>()

  /** Guards concurrent probe-driven catalog invalidations. */
  catalogInvalidationInFlight: Promise<void> | null = null

  /** Resolved agent tool catalogs keyed by their discovery context. */
  toolCatalogCache = new Map<string, { catalog: AgentToolCatalog; at: number }>()

  /**
   * Whether `ensureSession` confirmed the harness session natively holds the
   * conversation (non-empty provider history). `buildHistoryRecap` uses this to
   * avoid loading provider history a second time (A-13).
   */
  readonly sessionNativeHistory = new Map<string, boolean>()
  /**
   * Sessions a rebuild prefilled from only the newest part of the thread, and
   * the summary of what that prefill left in the database. Such a session
   * holds the tail natively, so it needs only the pointer (the thread id and
   * the queries that recover the rest) instead of a rendered replay.
   */
  readonly prefilledHistoryBoundaries = new Map<
    string,
    { summary: HistoryHandoffSummary; delivered: boolean }
  >()

  /**
   * Where the conversation resumes for a session adopted from a parked branch
   * after a harness switch, keyed by session id. `boundary` is the id of the
   * last message the parked native transcript already contains, or null to
   * replay the whole thread; `recap` memoizes the rendered delta for the
   * session's lifetime, and `repeat` says whether that delta has to ride every
   * later turn (a driver that does not retain a recap) instead of one.
   */
  readonly parkedSessionReplay = new Map<
    string,
    { boundary: string | null; repeat: boolean; recap?: string; recapBudget?: number }
  >()

  /**
   * Sessions the last {@link reconcileUnverifiedWork} sweep saw idle but has not
   * yet seen idle twice. A single quiet poll can land inside a compaction or
   * provider-retry gap, so a turn is only settled once its harness has reported
   * it idle on two consecutive sweeps.
   */
  ghostWorkingCandidates = new Set<string>()

  /**
   * Signature of the threads this process last announced as running.
   *
   * A turn emits several lifecycle transitions, and only the ones that move the
   * set of running threads are worth telling a sibling about   every
   * announcement costs it a re-read of the shared turn ledger.
   */
  localRunSignature = ''

  /** Auto-resume scheduler for harnesses that do not manage their own retries. */
  retryScheduler: RetrySchedulerService | null = null

  stopRemoteRetryReconciliation: (() => void) | null = null

  /** Verified device connectivity; null only before boot attaches it. */
  connectivity: ConnectivitySource | null = null

  /**
   * Resolves the model set an assistant task's assistant runs on. Attached by the
   * bootstrap, which owns the assistant manager; absent means assistant tasks get
   * no model fallback.
   */
  assistantAgentsResolver: ((task: Thread) => Promise<AssistantAgents | undefined>) | null = null

  /**
   * Records that an assistant task's turn settled with a final status, so the
   * assistant can note its last successful run when the run truly completes.
   * Attached by the bootstrap, which owns the assistant manager; absent means run
   * outcomes are not tracked.
   */
  assistantRunSettled: ((threadId: string, status: ThreadStatus) => void | Promise<void>) | null =
    null

  /**
   * Receives one report per gate the engine resolves without the user: a
   * question whose timer answered it, a secret card whose deadline closed it,
   * or an image-descriptor decision that timed out. Attached by the bootstrap,
   * which owns the durable attention store; absent means nothing is recorded.
   */
  autoAnswerRecorder: ((report: AutoAnswerReport) => void) | null = null

  /**
   * The report a run declared for its own turn, keyed by thread, held until the
   * turn settles.
   *
   * The file is written at finalization rather than at the moment of the call, so
   * it carries the settled status and the run time, and a turn that ends without a
   * final answer leaves no file behind. A new turn clears the entry, so a
   * declaration from an aborted turn can never be filed by a later one.
   */
  declaredAssistantReports = new Map<string, { title: string; markdown?: string }>()

  /**
   * The workspace-relative paths each live turn cited through the app-owned
   * `cio:cite-report` capability.
   *
   * A turn knows what it produced, so the cards the reader opens come from here
   * and never from an inference over the settled answer. The entry is consumed by
   * the settle, and a new turn clears it first, so work cited by a turn that never
   * settled cannot surface under a later one.
   */
  declaredCitations = new Map<string, string[]>()

  /** Coalesces live-activity repairs of a task's persisted working status. */
  workingStatusReconciliations = new Map<string, Promise<void>>()

  /**
   * When each session's working-status reconciliation last started.
   *
   * `markSessionWorking` runs on every streamed delta, and each reconciliation
   * costs two reads through the single-flight DB worker every UI read also
   * queues on, so this stamp is the interval gate that keeps one live turn from
   * spending the worker's whole capacity (see
   * `reconcileWorkingThreadStatus`). Entries are dropped when the session is
   * retired.
   */
  workingStatusReconciledAt = new Map<string, number>()

  readonly agentProcesses = new AgentProcessService()

  generatedArtifactService!: GeneratedArtifactService

  prototypePreviewRegistrar:
    ((previewSlug: string, canonicalRoot: string) => Promise<void>) | null = null

  /**
   * Tracks reasoning start timestamps per session per part id.
   * Used to stamp `time.start`/`time.end` on reasoning parts during streaming
   * and persist them to the message mirror on session idle.
   */
  reasoningTimes = new Map<string, Map<string, { start: number; end?: number }>>()

  /**
   * Tracks tool invocation timestamps per session per part id.
   * Used to stamp `state.time.start`/`state.time.end` on tool parts during
   * streaming and persist them to the message mirror on session idle.
   *
   * The action label the call earned at ingest rides along for the same reason.
   * It is derived once, from words that are gone by the time the transcript is
   * written (the sentence the agent wrote before the call), and the provider's
   * own message parts carry no label: without the copy the mirror re-derives one
   * from the command alone and shows the bare primitive (`Shell`) the live trace
   * never named.
   */
  toolTimes = new Map<string, Map<string, { start: number; end?: number; actionLabel?: string }>>()

  /**
   * Accumulated model-active generation time per session and assistant message.
   * The stream is the only clock available, so output signals and request
   * boundaries are folded into a {@link GenerationClock} whose total is stamped
   * onto the message as `generationMs`: the time the model spent generating,
   * excluding time-to-first-token and every tool wait.
   */
  generationClock = new GenerationClock()

  /** Steered messages held back from the harness while its active turn has a
   *  tool call in flight   the undo window. Keyed by sessionId. */
  heldSteers = new Map<string, HeldSteer>()

  /**
   * Per-session watchdog timers. Each timer is set after a prompt is sent and
   * reset on every SSE activity for that session. When the timer fires, provider
   * history is checked for an explicit failure; silence alone is never terminal.
   */
  sessionWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()

  /**
   * Per-session work-stall checks, keyed by sessionId.
   *
   * Each turn gets exactly one check, armed when the turn becomes active and
   * never moved by streaming events or steers. The record keeps the turn it was
   * armed for, so a turn that started without the previous one settling gets its
   * own full window instead of inheriting the old timer.
   */
  workStallChecks = new Map<string, { timer: ReturnType<typeof setTimeout>; turnKey: string }>()

  /**
   * Sessions whose active turn already reached its verdict, mapped to that turn:
   * the steer was sent, or a file action made it unnecessary. Cleared with the
   * turn, so the next turn gets its own single check.
   */
  workStallSettledTurns = new Map<string, string>()

  /**
   * Which harness still holds resources for which project, and how long each has
   * been quiet.
   *
   * The idle reaper releases a harness's runtime for a project (a pooled server,
   * a resident app-server, an in-memory session cache) after the grace period,
   * to free memory and any agent-spawned processes. The clock is per harness
   * because residency is: a thread of one harness working in a folder must not
   * keep another harness's runtime alive for hours after its own last turn. The
   * harness sessions themselves persist on disk and rehydrate when the harness is
   * next used.
   */
  harnessIdle = new HarnessIdleLedger()

  /**
   * Harnesses whose resident transports must be restarted as soon as no thread
   * is using them. A harness update that lands while a thread is still running
   * may not take that thread's transport away, so the restart is remembered and
   * the idle reaper applies it once the harness goes quiet.
   */
  deferredHarnessRestarts = new Set<string>()

  idleReaperTimer: ReturnType<typeof setInterval> | null = null

  // 5 minutes

  /** Timestamp of the last orphan sweep (see {@link sweepOrphanedProcesses}). */
  lastOrphanSweepAt = 0

  /** Timestamp of the last user interaction (e.g. sendPrompt, answerQuestion). */
  lastUserActivityAt = 0

  repositoryService = new RepositoryService()

  projectFilesService!: ProjectFilesService

  promptAssembler!: PromptAssembler

  secretVault!: SecretsService

  utilityRuntime!: UtilityRuntimeService

  utilityRegistry!: UtilityRegistryService

  agentSecrets!: AgentSecretService

  capabilityDiscovery!: CapabilityDiscoveryService

  /** Proves an MCP server connects, on demand from the Utilities page and editor. */
  mcpConnectionTest!: McpConnectionTestService

  /** OAuth authorization for remote MCP utilities, shared with the Utilities page. */
  mcpOAuthService!: McpOAuthService

  baseUrlProviders!: BaseUrlProviderService

  accountRegistry!: HarnessAccountRegistry

  utilityOrchestration!: UtilityOrchestrationService

  usageRepo!: HarnessUsageRepo

  assistantRepo!: AssistantRepo

  /**
   * The app's TypeSafe (Jev) decision capability, attached during boot.
   *
   * Null means the capability is not available at all, and every seam that asks
   * it for a judgement falls straight through to the code it ran before TypeSafe
   * existed. A seam never has to distinguish "not configured" from "down": both
   * are the same fallback, which is what keeps an outage from being a special case
   * in each caller.
   */
  typesafeDecision: TypesafeDecisionService | null = null

  /** Last reading of whether the capability is currently in a state that answers. */
  typesafeAnswerable: { value: boolean; checkedAt: number } | null = null

  utilityTurns = new Map<
    string,
    {
      driver: HarnessDriver
      projectId: string
      projectPath: string
      runtime?: PreparedUtilityRuntime
      gateway: UtilityTurnGateway
      threadId: string
      cleanupPromise?: Promise<void>
    }
  >()

  /** Threads whose user has invoked @cio-utility at least once (current turn
   *  or history). Once recorded, the setup + diagnostics contract stays
   *  reusable by the agent in every later turn of that thread without
   *  repeating the invocation. */
  cioUtilityThreads = new Map<string, true>()

  /** Threads whose user has opened a design session with @cio-design (current
   *  turn or history). A design is edited over many messages, so the session
   *  keeps the design capability active until the user leaves the thread. */
  cioDesignThreads = new Map<string, true>()

  /** Threads whose user has opened a video session with @cio-video (current
   *  turn or history). An edit is worked on over many messages, so the session
   *  keeps the video capability active until the user leaves the thread. */
  cioVideoThreads = new Map<string, true>()

  /** Threads whose user has opened an orchestration session with
   *  @cio-hey (current turn or history). The session is what briefs the agent on
   *  the workstation and app-control tools, so it stays active for every later
   *  turn of the thread rather than for one message. */
  cioOrchestrateThreads = new Map<string, true>()

  /**
   * Announces to the renderer that the terminal session behind a killed pid is
   * ending on purpose, so it does not respawn the shell. Wired by the bootstrap
   * from the PTY service, which is the only side that knows the sessions.
   */
  ptyStopAnnouncer: ((pid: number) => boolean) | null = null
}
