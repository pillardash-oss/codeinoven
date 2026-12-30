import type { TurnStepTimer } from '../chat/turn-dispatch-timer'
import type { AssistantReportingPatch } from '../../lib/assistant-authoring'
import { type Server } from 'http'
import type {
  ResolvedUtility,
  UtilityDefinition,
  UtilityDefinitionFor,
  PermissionLevel,
  AgentQuestion,
  AgentUtilitySuggestionEntry,
  AgentMcpSignInTarget,
  ThreadSearchResult
} from '../../lib/types'
import { StorageEngine } from '../storage/storage-engine'
import { SecretsService } from '../secrets/secrets-service'
import { UtilityRegistryService } from './utility-registry-service'
import { CuaBridgeService } from './cua-bridge-service'
import { type DesignSessionMode } from './cio-design-prompt'
import { type VideoSessionMode } from './cio-video-prompt'
import type { AuthoredWorkKind } from '../../lib/ipc/design'
import { type GatewayToolDefinition } from '../../lib/gateway-tools'
import type { OvenUtilityTurnUtility } from '../../lib/oven-utility-host'
import { type EngineeringToolOperation } from '../../lib/engineering-tools'
import { type CuaSnapshotView } from '../../lib/cua-driver'
import { CioDiagnosticsService } from './cio-diagnostics-service'
import { type McpClient } from '../agents/mcp-stdio-client'
import { type ImageDescriptorExecutor } from '../providers/image-descriptor-provider'
import { type UtilityGatewayEndpoint } from '../../lib/gateway-timeout'
import type { AgentSecretResolution } from './agent-secret-service'
import type { AgentQuestionGatewayResolution } from '../../lib/agent-question-request'
import type { ScopeToolContext } from '../workspaces/scope-tool-service'
import { UtilityScopeFootprintService } from './utility-scope-footprint'
import { type ThreadBankEntry } from './utility-orchestration/utility-turn-state'
import { type UtilitySuggestionResolution } from '../../lib/utility-suggestion'
import type { AgentMcpSignInResolution } from '../../lib/mcp-sign-in'
import type { McpOAuthService } from './mcp-oauth/mcp-oauth-service'
import { buildUtilityOrchestrationServiceUnits } from './utility-orchestration-service/utility-orchestration-service-units'
import type { ThreadSearchOptions } from '../database/repositories/thread-repo'

export const CUA_UTILITY_ID = 'cio:cua-driver'

export interface UtilityTurnRequest {
  harnessId: string
  projectId: string
  threadId: string
  /** Scope the calling thread works in; the default target of `cio:scope`. */
  scopeBucketId?: string
  /** Human-readable thread title, used to label Cua agent cursors. */
  threadTitle?: string
  projectPath: string
  /** Main thread session that owns this turn, for scoped user-decision events. */
  sessionId: string
  nativeCapabilities: string[]
  permissionLevel: PermissionLevel
  /**
   * Live check for whether the executing model can see images itself. Resolved
   * fresh on every eligibility pass (turn start and each mid-turn refresh) so a
   * vision report the user makes mid-turn hides the image descriptor from the
   * very next gateway search instead of only from the following turn.
   */
  resolveExecutingModelVisionCapable?: () => Promise<boolean>
  /** Explicit user intent grants the setup-only utility management operation. */
  allowManagement?: boolean
  /**
   * Whether this turn belongs to a design session: either the user opened it with
   * `@cio-design`, or an earlier turn opened it by activating the capability and
   * the app recorded it on the thread. A session promotes the app-owned design
   * capability to an active capability for the turn, so the playbook is already
   * in context and its preview operation is callable without a search and an
   * activation.
   */
  designSession?: DesignSessionMode
  /**
   * Whether this turn belongs to a video session: either the user opened it with
   * `@cio-video`, or an earlier turn opened it by activating the capability. It
   * does for the video capability what `designSession` does for the design
   * capability: promotes it to an active capability for the turn, so the edit
   * pass is in context and `preview` and `capture` are callable at once.
   */
  videoSession?: VideoSessionMode
  /**
   * Whether this turn belongs to an orchestration session the user opened with
   * `@cio-hey`. It no longer gates a tool: the workstation and app-control
   * routes ride every gateway turn. The session decides which orchestration
   * contract the turn carries, so the agent knows the tools exist and resolves a
   * request against the real catalog before acting.
   */
  /**
   * Whether this turn runs on Don's own thread. It is the gate for Don's tools:
   * only the orchestrator may read the assistant roster, delegate work to another
   * assistant, or record what the user asked to be called. No other assistant can
   * hand its work sideways or rename the person it serves.
   */
  donTurn?: boolean
  /**
   * Whether this turn belongs to a conversation started from a group chat, so
   * the assistant doing the work may say something back into that chat while it
   * runs. Granted by the run's own dispatch origin, never by the group itself.
   */
  groupChatTurn?: boolean
  orchestrationSession?: OrchestrationSessionMode
  /**
   * Whether this turn may delegate real work without the user having opened a
   * session with `@cio-hey`.
   *
   * A standing assistant run is the case this exists for: it belongs to no
   * project, the user never types into its thread, so it can never carry the tag,
   * and a worker it spawns could only write notes into the assistant's own
   * workspace instead of touching the project the work belongs to. The grant
   * opens the workstation tools only, and only for creating work on a machine;
   * the turn keeps its own permission level, so every action inside a dispatched
   * thread is gated exactly as that thread would gate it for the user.
   */
  delegationReach?: boolean
  /**
   * Whether this turn may create the thread's engineering artifacts (Brainstorm,
   * PRD, specification, Assignment) through the app-owned artifact tools. Set
   * for a real project thread's user turn, and never for a chat, an assistant
   * task or an Assignment worker, so those turns are offered none of the routes.
   */
  artifactTools?: boolean
  /** Present only for an active interview; the callback owns the exact note path/version. */
  saveBrainstormNotes?: (markdown: string) => Promise<{ path: string; version: number }>
  /**
   * Where a turn that does not run on this machine reaches its gateway.
   *
   * A turn whose harness runs on an Oven cannot use this app's loopback
   * endpoint: on that machine `127.0.0.1` is a different loopback, with nothing
   * listening. The caller that knows the machine supplies the endpoint it can
   * actually reach (the Oven's own utility host) together with the closer for
   * the relay that carries app-bound calls back here. Returning null keeps this
   * app's own endpoint, which is what every local turn gets.
   */
  resolveGatewayEndpoint?: (turn: {
    turnId: string
    token: string
    grants: readonly string[]
    appBaseUrl: string
    /** The turn's catalogue as the machine that runs it can execute it. */
    utilities: OvenUtilityTurnUtility[]
  }) => Promise<{ url: string; close?: () => void } | null>
  /**
   * Present only for an assistant's Getting started interview; the callback owns
   * the checkpoint path and replaces its content.
   */
  saveAssistantCheckpoint?: (markdown: string) => Promise<{ path: string }>
  /**
   * Present only for an assistant's Getting started interview; the callback writes
   * the name the conversation settles onto the assistant and broadcasts the change,
   * so every surface renames itself the moment the user answers rather than at the
   * end of the interview. How the assistant behaves has no callback: it is the
   * `Personality` section of the knowledge.
   */
  saveAssistantIdentity?: (identity: { name: string }) => Promise<void>
  /** Persist the clock choice during the live setup interview. */
  saveAssistantSchedule?: (scheduled: boolean) => Promise<void>
  /** Persist settled reporting choices during the live setup interview. */
  saveAssistantReporting?: (reporting: AssistantReportingPatch) => Promise<void>
  /**
   * Present only on a turn that runs a saved assistant. The callback holds the
   * report the run declared for this turn; the chat engine files it when the
   * turn settles, so the app never manufactures one from an ordinary answer.
   */
  saveAssistantReport?: (
    title: string,
    markdown?: string
  ) => Promise<{ status: 'queued'; title: string }>
  /**
   * Present on a live turn of any kind: the callback holds the workspace-relative
   * paths the turn cited as its own work, so the chat engine can publish one card
   * per entry when the turn settles.
   */
  citeWork?: (paths: string[]) => Promise<{
    cited: Array<{ name: string; path: string; kind: 'file' | 'directory' }>
    missing: string[]
  }>
  budgetContext: UtilityTurnBudgetContext
  attributeReinjectedResult: (attribution: UtilityResultAttribution) => void
  /**
   * The dispatching turn's own clock.
   *
   * Preparing a turn's utilities is where a project turn spends its largest
   * unaccounted wait (a registry pass over every installed utility, the Cua
   * Driver's install scan and spawn, the thread bank, the gateway server and the
   * audit trail). Reporting each of them as a step of the same dispatch keeps that
   * wait attributable in the dev log instead of leaving it inside one phase mark.
   */
  telemetry?: TurnStepTimer
}

export interface UtilityTurnBudgetContext {
  /** Selected model input allowance after output and tool headroom reserves. */
  selectedModelInputTokens: number
  /** Updated by chat-engine as soon as the final turn composition is known. */
  composedTurnTokens: number
  /** Persisted user message that owns utility work for this turn. */
  parentTurnId: string
}

export interface UtilityResultAttribution {
  featureCallId: string
  utilityId: string
  reinjectedTokens: number
  truncatedTokens: number
  success: boolean
  retryCause: string | null
}

/**
 * One computer-use operation an agent just ran, reported for every such
 * operation and not only the ones with a target process. A desktop-scoped run
 * (`get_desktop_state`, `escalate_session`, a desktop `hotkey`) names no pid,
 * yet it is still computer use and must still be visible to the user.
 */
export interface CuaOperationEvent {
  threadId: string
  /** Driver operation name, e.g. `drag`. */
  operation: string
  /** Target process, or null when the operation did not name one. */
  pid: number | null
  /** Turn-scoped Cua cursor session, when the driver declared one. */
  sessionId?: string
  /**
   * Where the run's own cursor now sits, in screen points, or null when the
   * driver reported no position.
   *
   * Read here, on this turn's own driver connection, because a Cua session
   * belongs to the MCP transport that created it: `get_agent_cursor_state`
   * refuses a session another transport opened ("session is not available to
   * this transport"). The PiP monitor owns a transport of its own for capture,
   * so only this client can read it, and the point travels with the operation
   * that moved the cursor.
   */
  cursor: { x: number; y: number } | null
  /**
   * The tier this turn runs at. The daemon's authorization mode is fixed when it
   * starts, so the PiP monitor has to ask for the same one the run already owns
   * rather than starting a second, differently-tiered daemon under it.
   */
  permissionLevel: PermissionLevel
}

export interface UtilityTurnGateway {
  id: string
  resolvedUtilities: ResolvedUtility[]
  instructions: string
  /** Tool-only instructions for harnesses with a native gateway bridge. */
  directInstructions: string
  /**
   * Turn-scoped loopback endpoint for direct-gateway harnesses whose persistent
   * session extensions cannot receive a per-turn launch overlay. Drivers like
   * Pi hand { url, token } to their bridge through a session-keyed channel;
   * `null` when the direct path is not in use for this turn.
   */
  directEndpoint: UtilityGatewayEndpoint | null
  /**
   * Whether this turn carries the explicit-setup contract (utility management and
   * app diagnostics). A gateway fixes its tool set when the turn starts, so a
   * caller that needs to grant management mid-turn has to read this to decide
   * whether the live gateway can serve the request or must be rebuilt.
   */
  managementEnabled: boolean
  cleanup(): Promise<void>
}

export type BrowserUtilityExecutor = (
  operation: string,
  input: Record<string, unknown>,
  context: {
    projectId: string
    threadId: string
    permissionLevel: PermissionLevel
    /** Harness session owning the turn, so attached-page approvals surface on its permission card. */
    sessionId?: string
  }
) => Promise<unknown>

/**
 * Runs one gateway invocation of the app-owned design capability for the turn
 * that made it. The app supplies one of these per operation group, because the
 * three halves have different owners: `preview` composes the loopback directory
 * preview with the in-app browser, `delegate` runs a prompt on the model the
 * user assigned to that design work, `generate` produces media with the model
 * assigned to a media craft, and `save-media` writes a generated asset
 * into the project as a file the design can reference.
 */
export type DesignCapabilityExecutor = (
  operation: string,
  input: Record<string, unknown>,
  context: { projectId: string; threadId: string }
) => Promise<unknown>

/**
 * Runs one gateway invocation of the app-owned follow-up capability.
 *
 * The app supplies it because the clock, the persistence and the resume are the
 * app's: the agent decides that a wake is worth scheduling and writes what it
 * should do, and never gets to reach any thread but the one it is running in.
 */
export type FollowUpExecutor = (
  operation: string,
  input: Record<string, unknown>,
  context: { projectId: string; threadId: string }
) => Promise<unknown>

/**
 * Runs one gateway invocation of the app-owned video capability for the turn
 * that made it. The two operations have different owners: `preview` composes the
 * loopback directory preview with the in-app browser, and `capture` adds the
 * frame render and the screenshot on top of the same serve-and-show path.
 */
export type VideoCapabilityExecutor = (
  operation: string,
  input: Record<string, unknown>,
  context: { projectId: string; threadId: string }
) => Promise<unknown>

/**
 * Reports that a turn entered an authored-work session by activating the
 * app-owned capability for it. The chat engine supplies this because it owns the
 * thread rows: recording the kind there is what docks the coordinator board and
 * keeps the session alive on the thread's later turns.
 */
export type AuthoredWorkSessionRecorder = (input: {
  projectId: string
  threadId: string
  kind: AuthoredWorkKind
}) => void

/**
 * Runs one gateway invocation of the app-owned scope and worktree capability
 * for the turn that made it. The chat engine supplies it because it owns the
 * thread's scope, project root and permission tier.
 */
export type ScopeToolExecutor = (
  input: Record<string, unknown>,
  context: ScopeToolContext
) => Promise<unknown>

/**
 * Runs one `cio_ask_secret` gateway request for the turn that made it: it
 * surfaces the secret card, awaits the user's submission, stores the values
 * (vault, and a utility credential when the agent named a capability) and
 * returns them so the calling tool can report the names without the values.
 * The chat engine supplies it because it owns the pending-question machinery
 * and the secret store.
 */
export type SecretRequestExecutor = (
  input: Record<string, unknown>,
  context: SecretRequestContext
) => Promise<AgentSecretResolution>

/**
 * Runs one app-owned `cio_ask_user` gateway request for the turn that made it:
 * it surfaces the full CodeInOven question card, waits for the user, and
 * returns the answers so the blocked tool call can continue in the same turn.
 */
export type AgentQuestionRequestExecutor = (
  questions: AgentQuestion[],
  context: AgentQuestionRequestContext
) => Promise<AgentQuestionGatewayResolution>

/** Which turn is asking, so the card is bound to the right thread and session. */
export interface AgentQuestionRequestContext {
  projectId: string
  threadId: string
  projectPath: string
  sessionId: string
  harnessId: string
}

/**
 * Resolves the environment an in-process gateway transport (Pi) applies to its
 * own session: the project's ENV files and the thread's collected secrets, which
 * a harness the app spawns per turn receives through its launch environment.
 *
 * A turn-start refresh names no command; a per-command refresh names the command
 * and the directory it runs in, so an inject rule and a package group can narrow
 * the values the way they do for a terminal line.
 */
export type SessionEnvironmentExecutor = (
  context: SessionEnvironmentContext
) => Promise<Record<string, string>>

/** Which turn is asking, and the command when one is already known. */
export interface SessionEnvironmentContext extends SecretRequestContext {
  /** Working directory the command will run in. */
  cwd?: string
  /** The command about to run, when the transport announces it first. */
  command?: string
  /** Leave out every value a ruled env file holds, for a process the agent reads. */
  withholdRuled?: boolean
}

/** Which turn is asking, so the card is bound to the right thread and session. */
export interface SecretRequestContext {
  projectId: string
  threadId: string
  projectPath: string
  sessionId: string
  harnessId: string
}

/**
 * Runs one app-owned process request for the turn that made it.
 *
 * Process lifecycle belongs to whoever started the process, and a shell command
 * can never prove it started its target, so the app is the only surface that may
 * stop one. The chat engine supplies this executor because it owns the agent
 * process service: the same tracker that lists a thread's harness processes,
 * records every descendant a session's shell spawned, and re-verifies ownership
 * before signalling a pid.
 */
export type AgentProcessExecutor = (
  action: 'list' | 'start' | 'stop',
  input: Record<string, unknown>,
  context: SecretRequestContext
) => Promise<unknown>

/**
 * Runs one `cio_util_suggest` gateway request for the turn that made it: it
 * surfaces the suggestion card, awaits the user's decision and returns it. The
 * chat engine supplies it because it owns the pending-question machinery. The
 * install itself stays with the gateway, which owns the registry, so the card
 * only ever reports a decision and an abandoned card can never install anything.
 */
export type UtilitySuggestionExecutor = (
  entry: AgentUtilitySuggestionEntry,
  context: UtilitySuggestionContext
) => Promise<UtilitySuggestionResolution>

/** Which turn is proposing, so the card is bound to the right thread and session. */
export interface UtilitySuggestionContext {
  projectId: string
  threadId: string
  projectPath: string
  sessionId: string
  harnessId: string
}

/**
 * Runs one MCP sign-in for the turn that needs it: it surfaces the card, awaits
 * the user's browser authorization and reports what they did. The chat engine
 * supplies it because it owns the pending-question machinery and the broadcast
 * the renderer reads; the authorization itself stays with the shared OAuth
 * service, so a grant a turn uses is a grant the Utilities page issued.
 */
export type McpSignInExecutor = (
  target: AgentMcpSignInTarget,
  context: McpSignInContext
) => Promise<AgentMcpSignInResolution>

/** Which turn is asking, so the card is bound to the right thread and session. */
export interface McpSignInContext {
  projectId: string
  threadId: string
  projectPath: string
  sessionId: string
  harnessId: string
}

/** Whether a turn is inside an orchestration session opened by `@cio-hey`. */
export type OrchestrationSessionMode = 'off' | 'start' | 'continue'

/**
 * Runs one orchestration tool for the turn that asked for it: it reads the
 * workstation or dispatches real work onto a chosen machine. The chat engine
 * supplies it because it owns thread creation, prompt sending and the turn
 * lifecycle the tools act on.
 */
/**
 * Runs one of Don's own operations for the turn that asked for it: read the
 * assistant roster, hand the request to one assistant, or read and store what the
 * user asked to be called. The chat engine supplies it because it owns assistant
 * lookup, thread creation and the turn lifecycle a delegation starts.
 */
export type DonExecutor = (
  operation: import('../../lib/don-tools').DonToolOperation,
  input: Record<string, unknown>,
  context: OrchestrationToolContext
) => Promise<unknown>

export type OrchestrationExecutor = (
  operation: OrchestrationToolOperation,
  input: Record<string, unknown>,
  context: OrchestrationToolContext
) => Promise<unknown>

/** The turn an orchestration call came from. */
export interface OrchestrationToolContext {
  projectId: string
  threadId: string
  projectPath: string
  sessionId: string
  harnessId: string
}

export type OrchestrationToolOperation = 'targets' | 'dispatch' | 'status' | 'answer' | 'continue'

/** The two app-control operations, mirrored from the tool catalog. */
export type AppControlOperation = 'catalog' | 'call'

/**
 * Runs one engineering artifact tool for the turn that asked for it: it creates
 * the thread's Brainstorm, PRD, specification or Assignment draft through the
 * machinery the Studio buttons use. The chat engine supplies it because it owns
 * the engines, the isolated generation sessions and the review surfaces those
 * artifacts land on.
 */
export type EngineeringToolExecutor = (
  operation: EngineeringToolOperation,
  input: Record<string, unknown>,
  context: EngineeringToolContext
) => Promise<unknown>

/** The turn an engineering artifact call came from. */
export interface EngineeringToolContext {
  projectId: string
  threadId: string
  projectPath: string
  sessionId: string
  harnessId: string
}

/** The turn a pawn agent call came from. */
export interface PawnToolContext {
  projectId: string
  threadId: string
  projectPath: string
  sessionId: string
  harnessId: string
}

/**
 * Runs one pawn agent tool call for the turn that asked for it: it spawns or
 * continues a background thread owned by that turn's agent. The chat engine
 * supplies it because it owns thread creation, sessions and turn completion.
 */
export type PawnToolExecutor = (
  input: Record<string, unknown>,
  context: PawnToolContext
) => Promise<unknown>

/** The turn a persistent-memory proposal call came from. */
export interface MemoryProposalToolContext {
  projectId: string
  threadId: string
  projectPath: string
  sessionId: string
  harnessId: string
}

/**
 * Runs one persistent-memory proposal tool call for the turn that asked for it.
 * The chat engine supplies it because it owns the thread memory, the pending
 * proposal queue and the approval broadcast.
 */
export type MemoryProposalToolExecutor = (
  input: Record<string, unknown>,
  context: MemoryProposalToolContext
) => Promise<unknown>

/** Runs one persistent-memory retrieval tool call for the turn that asked for it. */
export type MemoryRetrievalToolExecutor = (
  input: Record<string, unknown>,
  context: MemoryProposalToolContext
) => Promise<unknown>

/** The turn an app-control call came from. */
export interface AppControlContext {
  projectId: string
  projectPath: string | null
  threadId: string
  permissionLevel: PermissionLevel
}

/**
 * Runs one app-control tool for the turn that asked for it: it lists the app
 * surface or performs one app call through the renderer. The chat engine
 * supplies it because the app-control bridge lives beside the turn lifecycle.
 */
export interface AppControlExecutor {
  catalog: (input: Record<string, unknown>, context: AppControlContext) => Promise<unknown>
  call: (input: Record<string, unknown>, context: AppControlContext) => Promise<unknown>
}

export interface TurnState {
  grantedTools: GatewayToolDefinition[]
  id: string
  request: UtilityTurnRequest
  /**
   * Releases what placed this turn's endpoint, when it was not this app's own
   * listener (an Oven's utility host). Runs once, as the turn is cleaned up.
   */
  closeGatewayEndpoint?: () => void
  eligible: Map<string, ResolvedUtility>
  activated: Map<string, ResolvedUtility>
  clients: Map<string, McpClient>
  /**
   * The connection settings each cached client was opened with, keyed like
   * `clients`.
   *
   * A utility can be edited while a turn runs: its URL, headers, command or
   * arguments may all change under a connection this turn already holds. A
   * client opened with the old settings answers for the old endpoint, so the
   * signature is what lets the next call notice the change and reconnect
   * instead of quietly serving a stale one.
   */
  clientSignatures: Map<string, string>
  /**
   * Connections being established right now, keyed like `clients`.
   *
   * The gateway serves concurrent calls, so two of them can reach the same
   * utility before either has a client: a parallel tool call inside one turn, or
   * a turn whose agent fires several operations at once. Without this, both
   * spawn a server process and the slower one is overwritten in `clients` and
   * never closed, leaving an orphan holding the same shared resource (the Cua
   * daemon, an npm cache lock) that the surviving one needs.
   */
  connecting: Map<string, Promise<McpClient>>
  attributionSequence: number
  /** True once the agent has called the app utility-search tool this turn. */
  searched: boolean
  /** Session ids created for Cua utilities so cursor state is turn-scoped. */
  cuaSessionIds: Map<string, string>
  /**
   * The window snapshot the gateway handed the model, keyed `pid:window_id`.
   *
   * A Cua action addresses elements and pixels inside one snapshot, and the
   * driver's registry keeps a single slot per window that the app's own
   * computer-use preview refills once per action. Keeping the view
   * here is what lets an action name the snapshot its index truly belongs to,
   * and re-anchor that reference onto a fresh one when the registry has moved
   * on. See `src/lib/cua-driver.ts`.
   */
  cuaViews: Map<string, CuaSnapshotView>
  /** Utilities created through the explicit setup-only management capability. */
  managedUtilities: UtilityDefinition[]
  /** Lazily created read-only diagnostics provider, shared by every turn. */
  diagnostics: CioDiagnosticsService | null
  /** Lazily derived once because a turn may issue several refined searches. */
  projectSearchTerms: Promise<Set<string>> | null
  /** This thread's utilities bank, restricted to utilities eligible this turn. */
  bank: Map<string, ThreadBankEntry>
  /** When this turn last re-read the registry for newly installed utilities. */
  eligibilityRefreshedAt: number
}

/**
 * One entry of the per-thread utilities bank: the durable bookkeeping of every
 * utility this thread has activated at least once. Deliberately tiny (id,
 * name, kind, description) so later turns can invoke the utility directly by
 * id and re-list its docs with cio_util_docs_lookup after compaction.
 */
/** Thread bank entries survive app restarts as one small JSON file per thread. */
export const THREAD_BANK_DIRECTORY = 'utility-banks'
export const THREAD_BANK_MAX_ENTRIES = 64
export const THREAD_BANK_DESCRIPTION_LIMIT = 400

/** Shortest gap between mid-turn eligibility refreshes. Installing forces one
 *  immediately, so the interval only bounds how often a chatty agent re-reads the
 *  registry while a human-paced install still lands on the next gateway call. */
export const ELIGIBILITY_REFRESH_INTERVAL_MS = 1_000

/** Bridge handler for one gateway route: receives state plus the parsed body. */
export type GatewayBridgeHandler = (
  state: TurnState,
  input: Record<string, unknown>
) => Promise<unknown>

/**
 * Provides one small, app-owned MCP gateway instead of eagerly injecting every
 * utility schema. Utility selection and use remain scoped to a single turn.
 */
export class UtilityOrchestrationService {
  /**
   * One owner per concern. Each unit holds this engine and nothing else, so they
   * are safe to build first: none of them reads a field at construction.
   */
  readonly units = buildUtilityOrchestrationServiceUnits(this)
  readonly registry: UtilityRegistryService
  readonly vault: SecretsService
  /** Install folders for scoped utilities; resolved on first use. */
  scopeFootprint: UtilityScopeFootprintService | null = null
  scopeFootprintResolved = false
  readonly turns = new Map<string, { state: TurnState; scriptPath: string; token: string }>()
  readonly turnIdsByToken = new Map<string, string>()
  gatewayServer: Server | null = null
  gatewayBaseUrl: string | null = null
  gatewayStarting: Promise<string> | null = null
  readonly bridgeHandlers: ReadonlyMap<string, GatewayBridgeHandler>
  /** Routes answered with a structured payload beside their content parts. */
  readonly structuredRoutes: ReadonlySet<string>
  cuaActivityListener: ((event: CuaOperationEvent) => void) | null = null
  /** Delivery-capable tools are discovered once per connection, including older drivers. */
  readonly backgroundInputTools = new WeakMap<McpClient, ReadonlySet<string>>()
  /** Tools whose advertised input schema accepts the app's session label. */
  readonly sessionInputTools = new WeakMap<McpClient, ReadonlySet<string>>()
  imageDescriptorExecutor: ImageDescriptorExecutor | null = null
  artifactExecutor: DesignCapabilityExecutor | null = null
  browserExecutor: BrowserUtilityExecutor | null = null
  /** App-owned follow-up capability: schedules and cancels this thread's wakes. */
  followUpExecutor: FollowUpExecutor | null = null
  designPreviewExecutor: DesignCapabilityExecutor | null = null
  designMediaExecutor: DesignCapabilityExecutor | null = null
  videoPreviewExecutor: VideoCapabilityExecutor | null = null
  videoCaptureExecutor: VideoCapabilityExecutor | null = null
  scopeToolExecutor: ScopeToolExecutor | null = null
  secretRequestExecutor: SecretRequestExecutor | null = null
  agentQuestionExecutor: AgentQuestionRequestExecutor | null = null
  sessionEnvironmentExecutor: SessionEnvironmentExecutor | null = null
  /** The app-owned process tools: list, start and stop a thread's processes. */
  agentProcessExecutor: AgentProcessExecutor | null = null
  utilitySuggestionExecutor: UtilitySuggestionExecutor | null = null
  mcpSignInExecutor: McpSignInExecutor | null = null
  orchestrationExecutor: OrchestrationExecutor | null = null
  /** Don's own executor: the assistant roster, delegation and the user's name. */
  donExecutor: DonExecutor | null = null
  appControlExecutor: AppControlExecutor | null = null
  memoryProposalExecutor: MemoryProposalToolExecutor | null = null
  memoryRetrievalExecutor: MemoryRetrievalToolExecutor | null = null
  engineeringExecutor: EngineeringToolExecutor | null = null
  pawnExecutor: PawnToolExecutor | null = null
  /** How the app learns that this turn entered a design or video session. */
  authoredWorkSessionRecorder: AuthoredWorkSessionRecorder | null = null
  /** Serializes bank read-modify-write per thread so turns cannot clobber entries. */
  readonly bankWrites = new Map<string, Promise<void>>()
  constructor(
    readonly storage: StorageEngine,
    readonly database?: import('../database/database').Database,
    readonly cuaBridge = new CuaBridgeService(storage),
    /**
     * The one OAuth authorization service, shared with the Utilities page, so a
     * token a turn uses is a token the user authorized there. Absent in a
     * session that has no utility surface of its own.
     */
    readonly mcpOAuth: McpOAuthService | null = null
  ) {
    this.registry = new UtilityRegistryService(storage)
    this.vault = SecretsService.for(storage)
    this.bridgeHandlers = this.buildBridgeHandlers()
    this.structuredRoutes = this.buildStructuredRoutes()
  }

  /**
   * Hybrid thread search, wired by the engine that owns the thread manager.
   *
   * The diagnostics tool is the one app capability every turn carries, so this
   * is how an agent reaches the user's other conversations: keyword and semantic
   * matching over titles and content, bounded by the caller's own timeout.
   */
  threadSearch:
    ((query: string, options: ThreadSearchOptions) => Promise<ThreadSearchResult[]>) | null = null
  setThreadSearchProvider(
    provider:
      ((query: string, options: ThreadSearchOptions) => Promise<ThreadSearchResult[]>) | null
  ): void {
    return this.units['capability-invoke'].setThreadSearchProvider(provider)
  }
  buildBridgeHandlers(): ReadonlyMap<string, GatewayBridgeHandler> {
    return this.units['orchestration'].buildBridgeHandlers()
  }
  /**
   * Run one granted route for a turn, wherever the call arrived from.
   *
   * The app's own loopback listener and an Oven's utility host both reach the
   * same turns, so both go through one implementation of a route.
   */
  async callRouteForTurn(turnId: string, route: string, input: unknown): Promise<unknown> {
    return this.units['orchestration'].callRouteForTurn(turnId, route, input)
  }
  buildStructuredRoutes(): ReadonlySet<string> {
    return this.units['orchestration'].buildStructuredRoutes()
  }
  setImageDescriptorExecutor(executor: ImageDescriptorExecutor | null): void {
    return this.units['gateway-endpoints'].setImageDescriptorExecutor(executor)
  }
  setArtifactExecutor(executor: DesignCapabilityExecutor | null): void {
    return this.units['executors'].setArtifactExecutor(executor)
  }
  setBrowserExecutor(executor: BrowserUtilityExecutor | null): void {
    return this.units['executors'].setBrowserExecutor(executor)
  }
  setFollowUpExecutor(executor: FollowUpExecutor | null): void {
    return this.units['executors'].setFollowUpExecutor(executor)
  }
  setDesignPreviewExecutor(executor: DesignCapabilityExecutor | null): void {
    return this.units['executors'].setDesignPreviewExecutor(executor)
  }
  setAuthoredWorkSessionRecorder(recorder: AuthoredWorkSessionRecorder | null): void {
    return this.units['orchestration'].setAuthoredWorkSessionRecorder(recorder)
  }
  setDesignMediaExecutor(executor: DesignCapabilityExecutor | null): void {
    return this.units['executors'].setDesignMediaExecutor(executor)
  }
  setVideoPreviewExecutor(executor: VideoCapabilityExecutor | null): void {
    return this.units['executors'].setVideoPreviewExecutor(executor)
  }
  setVideoCaptureExecutor(executor: VideoCapabilityExecutor | null): void {
    return this.units['executors'].setVideoCaptureExecutor(executor)
  }
  setScopeToolExecutor(executor: ScopeToolExecutor | null): void {
    return this.units['tool-catalog'].setScopeToolExecutor(executor)
  }
  setSecretRequestExecutor(executor: SecretRequestExecutor | null): void {
    return this.units['executors'].setSecretRequestExecutor(executor)
  }
  setAgentQuestionExecutor(executor: AgentQuestionRequestExecutor | null): void {
    return this.units['executors'].setAgentQuestionExecutor(executor)
  }
  /** Register the resolver behind the in-process session environment route. */
  setSessionEnvironmentExecutor(executor: SessionEnvironmentExecutor | null): void {
    this.sessionEnvironmentExecutor = executor
  }
  /** Register the executor behind the app-owned process tools. */
  setAgentProcessExecutor(executor: AgentProcessExecutor | null): void {
    this.agentProcessExecutor = executor
  }
  setUtilitySuggestionExecutor(executor: UtilitySuggestionExecutor | null): void {
    return this.units['capability-invoke'].setUtilitySuggestionExecutor(executor)
  }
  setMcpSignInExecutor(executor: McpSignInExecutor | null): void {
    return this.units['executors'].setMcpSignInExecutor(executor)
  }
  setOrchestrationExecutor(executor: OrchestrationExecutor | null): void {
    return this.units['executors'].setOrchestrationExecutor(executor)
  }

  /** Register the executor behind Don's own tools. */
  setDonExecutor(executor: DonExecutor | null): void {
    return this.units['executors'].setDonExecutor(executor)
  }
  setAppControlExecutor(executor: AppControlExecutor | null): void {
    return this.units['executors'].setAppControlExecutor(executor)
  }
  setMemoryProposalExecutor(executor: MemoryProposalToolExecutor | null): void {
    return this.units['executors'].setMemoryProposalExecutor(executor)
  }
  setMemoryRetrievalExecutor(executor: MemoryRetrievalToolExecutor | null): void {
    return this.units['executors'].setMemoryRetrievalExecutor(executor)
  }
  setEngineeringExecutor(executor: EngineeringToolExecutor | null): void {
    return this.units['executors'].setEngineeringExecutor(executor)
  }
  setPawnExecutor(executor: PawnToolExecutor | null): void {
    return this.units['executors'].setPawnExecutor(executor)
  }
  onCuaActivity(listener: (event: CuaOperationEvent) => void): void {
    return this.units['executors'].onCuaActivity(listener)
  }
  async startTurn(request: UtilityTurnRequest): Promise<UtilityTurnGateway> {
    return this.units['turn-runtime'].startTurn(request)
  }
  async dispose(): Promise<void> {
    return this.units['orchestration'].dispose()
  }
  hasSearched(gatewayId: string): boolean {
    return this.units['capability-invoke'].hasSearched(gatewayId)
  }
  hasActivatedOnDemand(gatewayId: string): boolean {
    return this.units['capability-invoke'].hasActivatedOnDemand(gatewayId)
  }
  managedUtilities(gatewayId: string): UtilityDefinition[] {
    return this.units['capability-invoke'].managedUtilities(gatewayId)
  }
  async deleteThreadBank(threadId: string): Promise<void> {
    return this.units['orchestration'].deleteThreadBank(threadId)
  }
  async applyRegistryChange(utilityId: string): Promise<void> {
    return this.units['orchestration'].applyRegistryChange(utilityId)
  }
}

/**
 * The key one window's remembered snapshot is filed under.
 *
 * A window is the driver's own scope for a snapshot: it refuses a `window_id`
 * that no longer exists, and a snapshot of one window never answers for
 * another, so the pid completes the key rather than defining it.
 */
export function cuaViewKey(pid: number, windowId: number): string {
  return `${pid}:${windowId}`
}

/** A gateway-authored refusal, in the same shape the driver refuses in. */
export function refusalResult(message: string): Record<string, unknown> {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/**
 * The utility a connection can be opened for, or the reason it cannot be.
 *
 * The two callers of `ensureMcpClient` both need this narrowing before they can
 * reach the connection path, so it lives here rather than being restated at each
 * of them.
 */
export function mcpCapableUtility(
  utility: UtilityDefinition
): UtilityDefinitionFor<'mcp'> | UtilityDefinitionFor<'computer_use'> {
  if (utility.kind !== 'mcp' && utility.kind !== 'computer_use') {
    throw new Error(`Utility kind "${utility.kind}" does not expose an MCP client`)
  }
  return utility
}

/**
 * The screen-point cursor one `get_agent_cursor_state` result reports, or null.
 *
 * The driver answers `structuredContent.position` with `{x, y}` in screen points
 * while the cursor is known, and with `null` before the session's cursor has
 * moved. Its refusals arrive as a resolved result carrying `isError`, so a
 * payload that has no point reads as "no position" rather than throwing. The
 * coordinates have to be real numbers: a payload with a missing one is not the
 * point `(0, 0)`.
 */
export function agentCursorPoint(result: unknown): { x: number; y: number } | null {
  if (typeof result !== 'object' || result === null) return null
  const structured = (result as Record<string, unknown>)['structuredContent']
  if (typeof structured !== 'object' || structured === null) return null
  const position = (structured as Record<string, unknown>)['position']
  if (typeof position !== 'object' || position === null) return null
  const x = (position as Record<string, unknown>)['x']
  const y = (position as Record<string, unknown>)['y']
  if (typeof x !== 'number' || typeof y !== 'number') return null
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null
}
