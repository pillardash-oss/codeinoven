import type {
  AgentBankedResets,
  AgentEvent,
  AgentMessage,
  AgentPart,
  AgentQuestionRequest,
  AgentRateLimitWindow,
  AgentUsageCredits,
  PromptAttachment,
  ThreadSettings,
  ProviderCatalog,
  HarnessCommand,
  PermissionReply,
  ResolvedUtility,
  UtilityKind
} from '../../lib/types'
import type { UtilityGatewayEndpoint } from '../../lib/gateway-timeout'
import type { TokenUsageScope } from '../../lib/usage-rate'

/** Callback invoked whenever the harness emits a streaming event. */
export type AgentEventCallback = (event: AgentEvent) => void

/** A steer failed because its transport is gone; do not resend it as a new turn. */
export class SteerDeliveryFailedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SteerDeliveryFailedError'
  }
}

/**
 * A provider kept an interactive question after the turn process that owned it
 * exited. The chat engine can recover by resuming the persisted session with
 * the user's decision instead of trying to write to a closed input stream.
 */
export class InactiveQuestionTurnError extends Error {
  constructor(
    readonly sessionId: string,
    readonly requestId: string,
    harnessName: string
  ) {
    super(`The ${harnessName} turn ended while question ${requestId} was awaiting a response`)
    this.name = 'InactiveQuestionTurnError'
  }
}

/**
 * A turn's input pipe cannot carry a tool interaction any more.
 *
 * Every permission reply, question answer and tool result travels that one
 * pipe. Once the harness stopped reading it, a write is not delayed   it is
 * lost, and the harness reports it later as "AbortError: Stream closed" with
 * no context at all. Naming the state lets every caller fail its tool right
 * away with a reason the user can act on, instead of leaving a spinner behind
 * a call that can never come back.
 */
export class TurnInputClosedError extends Error {
  constructor(
    readonly sessionId: string,
    harnessName: string,
    options?: ErrorOptions
  ) {
    super(
      `The ${harnessName} turn is no longer accepting input, so this request could not be delivered to it`,
      options
    )
    this.name = 'TurnInputClosedError'
  }
}

/**
 * The chat engine still tracks a question as pending, but the driver's own
 * bookkeeping already dropped it (the harness answered/cancelled it through
 * another path, or the driver instance was reset). Retrying the same reject
 * or reply against the driver can never succeed, so the chat engine should
 * treat this as an already-resolved question instead of leaving the user
 * stuck retrying a dismissal that will always fail the same way.
 */
export class QuestionRequestGoneError extends Error {
  constructor(
    readonly sessionId: string,
    readonly requestId: string,
    harnessName: string
  ) {
    super(`The ${harnessName} question ${requestId} is no longer pending on the driver`)
    this.name = 'QuestionRequestGoneError'
  }
}

/**
 * The chat engine still tracks a permission as pending after the driver's
 * underlying request has already been resolved or discarded. Permission-card
 * replies are idempotent at this boundary so a late renderer response can
 * reconcile the engine state instead of surfacing a permanent IPC error.
 */
export class PermissionRequestGoneError extends Error {
  constructor(
    readonly sessionId: string | undefined,
    readonly requestId: string,
    harnessName: string
  ) {
    super(`The ${harnessName} permission ${requestId} is no longer pending on the driver`)
    this.name = 'PermissionRequestGoneError'
  }
}

/** Features a harness can reliably provide to CodeInOven. */
export interface HarnessCapabilities {
  /** Truthful process topology used for app-wide host and RAM policy. */
  runtimeTopology: {
    kind: 'shared_server' | 'shared_daemon' | 'embedded' | 'turn_process'
    scope: 'application' | 'session'
    /** Upstream may still create one worker process for each executing session. */
    sessionWorkers?: boolean
  }
  streaming: boolean
  /** Can append user input to the provider's currently active turn. */
  steering: boolean
  nativeResume: boolean
  messageHistory: 'native' | 'mirrored'
  interactivePermissions: boolean
  attachments: boolean
  commands: boolean
  providerCatalog: boolean
  /** Emits structured waiting/error lifecycle events instead of silent stalls. */
  sessionStatus: boolean
  /** Reports model context limits and per-turn token/cost telemetry. */
  contextUsage: boolean
  /** Supports an explicit user-requested context compaction. */
  compaction: boolean
  /**
   * The harness supplies a script runner (pi's `codemode`) that can drive
   * many independent operations inside one model call. Turn instructions name
   * it only when it exists, because a batching rule that references a missing
   * tool is ignored.
   */
  codeMode?: boolean
  /** Emits provider-normalized child-agent lifecycle activity. */
  subagents: boolean
  /**
   * The driver itself reconciles a settled turn's task list from inside the
   * harness (pi's core-tools extension wakes the agent on `agent_settled`).
   * The chat engine's task-list guard skips such drivers so a stale list is
   * never nudged twice for the same turn.
   */
  handlesTaskReconcile?: boolean
  /**
   * The driver reads the answer out of the current turn's task-list reconcile
   * exchange: `taskReconcileAnswerId` reports the message that owns the answer
   * the exchange must not replace. Only meaningful with `handlesTaskReconcile`,
   * where the nudge happens inside the harness and the app has no prompt of its
   * own to look for.
   */
  reportsTaskReconcileAnswer?: boolean
  /** Can force a model response through a validated JSON-schema output tool. */
  structuredOutput?: boolean
  /**
   * What one reported token count describes. A tokens-per-second figure divides
   * the count by the time the model spent generating, so a count that covers
   * more than the message it is attached to cannot be divided by one message's
   * window.
   *
   * - `message` (the default): the count covers the message it is reported on.
   * - `request`: the count covers one request, so consumers sum the counts of
   *   the requests that produced a message instead of keeping the largest.
   * - `session`: the count is cumulative for the harness session and never
   *   describes a single message, so no consumer may attribute it to one.
   */
  tokenUsageScope?: TokenUsageScope
  /** Utility capabilities already supplied natively by this harness. */
  nativeUtilities?: UtilityKind[]
  /**
   * The harness schedules and performs its own provider retry after a reset
   * (it emits a `waiting` session status with `retryAt` and resumes the turn
   * itself). The app records every harness's reset wait in the retry scheduler
   * so it survives an app restart; harnesses that resume their own turns simply
   * clear that record when they resume (`session.status` `working`).
   */
  scheduledRetry?: boolean
}

/** Provider-neutral JSON-schema output request for deterministic agent results. */
export interface StructuredOutputRequest {
  schema: Record<string, unknown>
  retryCount?: number
}

/** Raw effective definition reported by a harness for one provider/model. */
export interface HarnessToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** Provider-neutral input supplied when a harness prepares utility injection. */
export interface UtilityRuntimePreparationRequest {
  projectPath: string
  /** Selected provider for this turn, when the harness exposes provider selection. */
  providerId?: string
  resolvedUtilities: ResolvedUtility[]
  /**
   * How long the harness transport must wait for one app-owned gateway call.
   * A transport with its own request timeout (OpenCode's MCP client defaults to
   * 60 seconds) must raise it to this, or a human-paced call such as
   * `cio_ask_secret` is abandoned while its card is still on screen.
   */
  gatewayRequestTimeoutMs?: number
}

/** One ephemeral configuration file requested by a harness adapter. */
export interface UtilityRuntimeConfigFile {
  /** Stable caller-facing key used to retrieve the materialized absolute path. */
  id: string
  /** Relative path beneath the isolated runtime configuration directory. */
  relativePath: string
  content: string
}

/**
 * Harness-specific additions to a provider-neutral utility activation plan.
 * Values remain inert until UtilityRuntimeService materializes the overlay.
 */
export interface UtilityRuntimeOverlay {
  /**
   * The harness cannot safely expose the per-turn gateway for this launch.
   * Skill instructions remain available, but gateway-backed utilities are not advertised.
   */
  gatewayAvailable?: boolean
  env?: Record<string, string>
  args?: string[]
  configFiles?: UtilityRuntimeConfigFile[]
  allowedTools?: string[]
  /**
   * A harness-specific paragraph appended to the turn's utility instructions.
   * A transport that does not expose MCP tools under their own names (Antigravity
   * routes every MCP tool through its `call_mcp_tool` meta-tool) has to say so,
   * or the agent is told to call a tool that is not in its list.
   */
  instructions?: string
}

/** Materialized launch overlay owned by CodeInOven for one runtime activation. */
export interface PreparedUtilityRuntime {
  id: string
  directory: string
  manifestPath: string
  env: Record<string, string>
  args: string[]
  configPaths: Record<string, string>
  allowedTools: string[]
  /** Safe to call repeatedly, including after partial external teardown. */
  cleanup(): Promise<void>
}

/**
 * The plan and progress the owning thread is executing, published per turn so a
 * driver-owned compaction checkpoint can rebuild context from them when a
 * transcript can no longer be summarized. `planPath` and `progressPath` are
 * absolute when the artifacts were located, so a checkpoint can re-read the
 * newest version instead of the one captured at turn start.
 */
export interface CompactionFallbackContext {
  /** Owning thread, so a deterministic checkpoint hands its id to the successor. */
  threadId?: string | null
  plan: string | null
  progress: string | null
  planPath: string | null
  progressPath: string | null
}

/** Authentication operations a harness exposes without implied account switching. */
export interface HarnessAuthCapabilities {
  status: boolean
  loginHandoff: boolean
  logout: boolean
  accountActivation: boolean
  multipleAccounts: boolean
  /**
   * The harness presents its own interactive provider picker inside the login
   * terminal (e.g. `opencode auth login`), so the UI launches the bare login
   * command and lets the user choose the provider there instead of guessing
   * from an incomplete in-app catalog.
   */
  pickerLogin: boolean
  /**
   * CodeInOven can persist an API key for a provider into the harness's own
   * credential store (e.g. Pi's auth.json), so catalog providers can be
   * connected headlessly without the harness's interactive flow.
   */
  apiKeyEntry: boolean
  /**
   * CodeInOven can run the harness's own sign-in flow in-app (Pi, through
   * pi-ai's `login()`), so a harness with no CLI to hand to a terminal   a
   * bundled runtime like Pi   is still signable. Surfaces must prefer this
   * over `loginHandoff`, which cannot produce a command for a bundled runtime.
   */
  inAppLogin: boolean
}

export interface HarnessAuthAccount {
  id: string
  /** Stable provider id used by models, login, and logout commands. */
  providerId: string
  label: string
  method?: string
  active?: boolean
}

export interface HarnessAuthStatus {
  state: 'authenticated' | 'unauthenticated' | 'unknown' | 'error'
  accounts: HarnessAuthAccount[]
  detail?: string
}

export interface HarnessLoginOptions {
  mode?: 'default' | 'subscription' | 'console' | 'device'
  accountHint?: string
  sso?: boolean
  /** Provider to authenticate against, for harnesses that support per-provider login. */
  providerId?: string
}

/**
 * A command the UI may hand to a user-controlled terminal. Merely creating a
 * handoff never starts the command or mutates harness credentials.
 */
export interface HarnessLoginHandoff {
  kind: 'terminal'
  command: string
  args: string[]
  environment?: Record<string, string>
  /** Account whose credential home the login writes into, when main bound one. */
  accountId?: string
  title: string
  mutatesGlobalCredentials: boolean
}

/** Options for sending a prompt to the harness. */
export interface SendPromptOptions {
  /** Tool-free auxiliary inference, isolated from engineering instructions. */
  minimalContext?: boolean
  sessionId: string
  settings: ThreadSettings
  text: string
  attachments: PromptAttachment[]
  /** Enforce a non-mutating harness sandbox for temporary inspection chats. */
  readOnly?: boolean
  /**
   * Lean app-managed opencode agent name (e.g. `cio-chat`) for trimmed
   * lightweight modes. Non-opencode drivers ignore it; the opencode driver
   * emits it in the prompt body so the harness prunes denied tool/skill
   * schemas server-side. Omitted for engineering/implement modes, which keep
   * the full built-in opencode experience.
   */
  agent?: string
  /** Injected system prompt when Engineering is enabled. */
  systemPrompt?: string
  /**
   * Restored conversation history for a rebuilt session (fork, account or
   * harness switch, edited/deleted history, lost session). It is delivered in
   * the USER channel as its own delimited message, never the system prompt,
   * because the replay mixes the user's words, tool output, and file content.
   * The driver must add it at send time only and never persist it into the
   * mirror's transport, so the next recap is built from a transcript that
   * cannot already contain one.
   */
  historyRecap?: string
  /** Exact harness tool IDs allowed for this turn; omitted to use harness defaults. */
  allowedTools?: string[]
  /** Force the response through the harness's validated structured-output tool. */
  structuredOutput?: StructuredOutputRequest
  /**
   * ID assigned to the user message. Mirrored drivers should
   * use this ID so the driver's transcript merges cleanly with the on-disk
   * mirror. Drivers that do not own message history can ignore it.
   */
  userMessageId?: string
}

/**
 * One explicit auxiliary candidate: the provider and model a disposable
 * auxiliary completion must use. Structurally identical to the drivers' own
 * `TitleModelCandidate`, so callers can pass either shape.
 */
export interface AuxiliaryModelCandidate {
  providerId: string
  modelId: string
}

/**
 * Explicit candidates that replace a driver's own auxiliary model discovery.
 * The shared one-shot runner still appends the settings' own provider/model as
 * the last-resort candidate and de-duplicates it, so a caller that pins the
 * same model in `settings` gets exactly one attempt. Passing this is how a
 * user-configured auxiliary model overrides every harness's built-in
 * cheap-model preference (`AppConfig.auxiliaryAgents`).
 */
export interface AuxiliaryCandidateOverride {
  candidates?: AuxiliaryModelCandidate[]
}

/** Input for one disposable, provider-owned thread-title completion. */
export interface GenerateTitleOptions extends AuxiliaryCandidateOverride {
  settings: ThreadSettings
  message: string
  /** Parent turn whose authenticated transport permits a safe auxiliary title process. */
  parentSessionId?: string
}

/**
 * One self-contained auxiliary completion run against the harness's cheapest
 * available model, shared by every disposable cheap-model scenario (title
 * generation, speech lessons, memory proposals, search summaries, …).
 */
export interface CheapModelRequest extends AuxiliaryCandidateOverride {
  /** Optional model-specific input budget and response validation for specialized tasks. */
  preparePrompt?: (candidate: { providerId?: string; modelId?: string }) => string
  validateResponse?: (raw: string) => string | null
  settings: ThreadSettings
  /** Short scenario label used as the disposable session title. */
  purpose: string
  /** Complete, self-contained prompt. No conversation history is attached. */
  prompt: string
  /** Parent turn whose authenticated transport permits a safe auxiliary process. */
  parentSessionId?: string
  /** Time budget per candidate attempt. Defaults to the harness standard. */
  timeoutMs?: number
}

/** Outcome of one cheap-model candidate attempt. */
export interface CheapModelAttempt {
  providerId: string
  modelId: string
  ok: boolean
  failure: string | null
}

export interface CheapModelResult {
  /** Validated response text, or null when every candidate attempt failed. */
  text: string | null
  attempts: CheapModelAttempt[]
}

/** Input for one disposable heartbeat "ping" completion, pinned to the exact selected model. */
export interface SendHeartbeatPingOptions {
  settings: ThreadSettings
}

/** Provider-neutral input appended to an already active harness turn. */
export interface SteerPromptOptions {
  sessionId: string
  text: string
  attachments: PromptAttachment[]
  userMessageId?: string
}

/**
 * One nested worker whose work continues on the instance adopting a thread.
 *
 * A thread move stops the departing process, so a worker that runs inside it
 * only survives as its own persisted session. This is the roster entry that
 * lets the adopting instance open that session and keep the worker running
 * under the same id the primary agent already knows.
 */
export interface HandoffWorkerSession {
  /** Id the primary agent used for this worker in its own tool calls. */
  agentId: string
  /** Task label, i.e. what the worker was asked to do. */
  purpose: string
  /** Persisted session file the worker continues from. */
  sessionFile: string
  /** Child session id the primary thread's card is keyed by. */
  childSessionId?: string
  /** `provider/model-id` the worker ran on, when the card recorded it. */
  modelId?: string
  /** Reasoning effort the worker ran with. */
  thinkingLevel?: string
  /** The instructions the worker was spawned with, replayed on resume. */
  prompt?: string
}

/**
 * HarnessDriver   the contract every AI harness must fulfill to participate
 * in CodeInOven's chat engine. Each driver encapsulates the harness's headless
 * communication strategy (HTTP+SSE, subprocess JSONL, WebSocket, etc.) and
 * translates raw harness output into the unified AgentEvent stream.
 *
 * Drivers are transport-only: they know nothing about threads, projects, or
 * permission policy. Coordination lives in the ChatEngine.
 */
export interface HarnessDriver {
  readonly id: string
  readonly name: string
  /** Capabilities exposed by this harness adapter. */
  readonly capabilities: HarnessCapabilities
  readonly authCapabilities?: HarnessAuthCapabilities

  /**
   * Whether a history recap handed to this harness for a turn survives in the
   * harness's own transcript afterwards. Drivers that fold the recap into the
   * turn's prompt text (the default) retain it, so a restored delta is sent
   * once. pi returns the recap from a context hook for that turn only and never
   * records it, so the engine has to replay the delta on every later turn of an
   * adopted session or the restored conversation disappears after one answer.
   */
  readonly retainsRecapInTranscript?: boolean

  /**
   * Whether this session exists only to run one auxiliary completion (title,
   * grade, probe) rather than a user turn.
   *
   * The engine asks before it writes a driver audit row it cannot attribute: an
   * auxiliary session is opened outside the session registry, so the row has no
   * project, thread or turn, and saying "this was a probe" is the difference
   * between a filterable audit trail and one with silent gaps.
   */
  isAuxiliarySession?(sessionId: string): boolean

  /** Attach task-level process tracking after driver construction. */
  setProcessObserver?(observer: AgentProcessObserver): void

  /** Ensure the driver's backend is ready (e.g. spawn server). Called lazily. */
  ensureReady(projectPath: string): Promise<void>

  /** Create a new conversation session bound to a project directory. */
  createSession(projectPath: string, title: string): Promise<string>

  /** Permanently discard a provider session when the transport supports it. */
  deleteSession?(projectPath: string, sessionId: string): Promise<void>

  /** Discard every durable session record this driver holds for one thread. */
  deleteThreadSessions?(
    projectPath: string,
    threadId: string,
    knownSessionIds?: readonly string[]
  ): Promise<void>

  /**
   * Generate a title in an isolated disposable session. Implementations choose
   * their cheapest available model, then fall back to the active thread model.
   */
  generateTitle(projectPath: string, options: GenerateTitleOptions): Promise<string | null>

  /**
   * Run one self-contained completion in a disposable session, cheapest
   * candidate first, falling back to the active thread model. Handles per-
   * attempt timeouts and reports per-candidate outcomes. The single entry
   * point every cheap-model scenario must go through.
   */
  provideCheapModel(projectPath: string, request: CheapModelRequest): Promise<CheapModelResult>

  /**
   * The candidate list this driver's own auxiliary one-shot runs would try when
   * the caller pins no candidates   its discovered cheap models   or null until
   * it has discovered one.
   *
   * A caller that also appends the settings' own provider/model can therefore
   * name a run's complete route. Null is the honest answer for a route that is
   * not known, and callers must treat it as "do not know", never as "closed":
   * a route wrongly reported closed postpones work that could run.
   */
  auxiliaryRouteCandidates?(): readonly AuxiliaryModelCandidate[] | null

  /**
   * Until when every given candidate sits inside a provider usage window the
   * provider itself reported, or null while at least one of them is free (or
   * when nothing is known about them).
   *
   * The caller names the complete route: for an auxiliary assignment that is
   * the single pinned model, and for a harness's own route it is
   * `auxiliaryRouteCandidates()` plus the settings' provider/model. Background
   * work consults this before it spends a harness process, so an account whose
   * provider already said "try again at <time>" is not probed once per queued
   * job. Drivers without auxiliary one-shot work omit both methods.
   */
  auxiliaryWindowUntil?(candidates: readonly AuxiliaryModelCandidate[]): number | null

  /**
   * Send a single disposable "ping" completion pinned to the exact model in
   * `options.settings` (no cheap-candidate substitution) so a configured
   * Heartbeat keeps that specific provider's usage window warm. Resolves
   * true when any reply was received.
   */
  sendHeartbeatPing(projectPath: string, options: SendHeartbeatPingOptions): Promise<boolean>

  /**
   * Best-effort release of a project's in-memory harness resources without
   * deleting any sessions. Called by the idle reaper after a project has been
   * fully idle for a grace period. The harness session(s) persist on disk and
   * rehydrate on next use.
   */
  releaseProjectResources?(projectPath: string): Promise<void> | void

  /**
   * Sessions whose turn has ended but which still have a command running in the
   * background of the harness.
   *
   * Such a session owns no running turn, so nothing else can see it, yet the
   * command dies with this process and its completion is what wakes the thread.
   * A quit or an update install therefore interrupts it exactly as it interrupts
   * a running turn, and the close/update prompts need to be told.
   */
  backgroundWorkSessions?(): string[]

  /** Whether this process already holds the native session writer. */
  hasSessionWriter?(projectPath: string, sessionId: string): boolean

  /**
   * Release an idle native session before another app instance resumes it.
   * Drivers that do not hold cross-process native writers omit this operation.
   */
  releaseIdleSessionForTransfer?(
    projectPath: string,
    sessionId: string
  ): Promise<IdleNativeSessionReleaseResult>

  /**
   * Whether {@link releaseIdleSessionForTransfer} would succeed once this
   * thread's own turn has stopped, answered without stopping anything.
   *
   * A transfer stops the run before it releases the writer, because a harness
   * that holds a native writer can only hand it over while no turn is running.
   * A driver that can answer this read-only question lets the caller refuse
   * while the run is still alive, instead of stopping it and then discovering
   * the hand-off is impossible. The thread's own in-flight turn is not a
   * blocker: the caller is about to stop it.
   */
  canHandOffIdleSession?(
    projectPath: string,
    sessionId: string
  ): Promise<IdleNativeSessionHandOffProbe>

  /** Send a prompt; responses stream back via the event callback. Non-blocking. */
  sendPrompt(projectPath: string, opts: SendPromptOptions): Promise<void>

  /**
   * Bring this session's transport up before a prompt needs it.
   *
   * Best-effort and optional on purpose: a driver whose transport cannot start
   * without a prompt simply omits it, and the engine treats that as nothing to
   * warm rather than as a failure. The caller has already created the session, so
   * an implementation only has to start the process, establish the session's
   * channel and leave it idle; the turn that follows must behave exactly as it
   * would have without this call.
   */
  warmSession?(projectPath: string, sessionId: string): Promise<void>

  /** Append user input to the active turn using the harness's native steering protocol. */
  steerPrompt?(projectPath: string, opts: SteerPromptOptions): Promise<void>

  /**
   * Ask the harness whether a session currently has a live agent loop. Used by
   * restart recovery: the engine's in-memory session-status map is empty after
   * a restart, but the harness process may have survived and still be running
   * the pre-restart turn   resuming such a session spawns a second concurrent
   * run that interleaves outputs and derails both turns. Drivers without a
   * status probe simply omit this; callers treat `false`/throwaway errors as
   * "not busy" to keep the legacy behavior.
   */
  isSessionBusy?(projectPath: string, sessionId: string): Promise<boolean>

  /** Whether the driver still has a registered live turn for this session.
   *  When absent, callers must assume a turn may exist. Used by the engine's
   *  watchdog to distinguish a driver that lost its turn registration (e.g.
   *  pi's auto-compaction gap) from one still streaming. */
  hasActiveTurn?(sessionId: string): boolean

  /**
   * Whether a running turn can absorb new user input right now.
   *
   * A live process is not enough: a turn whose input pipe is already closed
   * has nothing left to stream into, so a steer sent there is dropped by the
   * pipe and lost. Callers use this to decide between steering the running
   * turn and dispatching the message as a new turn, and a new turn always
   * rebuilds the harness environment from scratch. Drivers without a
   * streaming input omit it, and callers fall back to `hasActiveTurn`.
   */
  acceptsSteer?(sessionId: string): boolean

  /** Load the full message history for a session. */
  loadMessages(projectPath: string, sessionId: string): Promise<AgentMessage[]>

  /** Flush-aware transcript load for a delegated child session. When
   *  `waitForFlush` is false the caller guarantees the child session is no
   *  longer live, so a pi driver must not block on a transcript file that
   *  can never appear. Optional: drivers without special child-session
   *  semantics treat it like `loadMessages`. */
  loadSubagentMessages?(
    projectPath: string,
    sessionId: string,
    options?: {
      waitForFlush?: boolean
    }
  ): Promise<AgentMessage[]>

  /**
   * Whether the harness itself holds this session's conversation, probed
   * cheaply and without parsing a transcript. The engine's replay decision
   * cannot use `loadMessages` for this, because a driver may serve its own
   * durable mirror for a session the harness will boot cold, and reading that
   * as harness-held history suppresses the replay the rebuilt session needs.
   * A driver that omits this keeps the previous behavior (`loadMessages`
   * returning messages counts as native history). Best-effort; callers treat a
   * throw as unknown rather than as "no history".
   */
  holdsNativeHistory?(projectPath: string, sessionId: string): Promise<boolean>

  /**
   * Carry a replaced session's native conversation binding over to its
   * replacement, so a harness that persists its own transcript (native resume)
   * keeps resuming the real history instead of silently degrading every later
   * turn to the engine's history recap. Best-effort; implementations must not
   * throw when the old session is unknown or its transcript is gone.
   */
  inheritNativeSession?(
    projectPath: string,
    fromSessionId: string,
    toSessionId: string
  ): Promise<boolean>

  /** Stamp the owning thread onto a session record so the driver can later
   * relocate the thread's sessions across harness switches. Best-effort. */
  tagSessionThread?(projectPath: string, sessionId: string, threadId: string): Promise<void>

  /**
   * Restore this session's native conversation binding from the driver's most
   * recent resumable session record for the given thread. Used when a thread
   * returns to a harness after a switch: the thread's session slot moved to
   * the other harness, but this harness still holds the real transcript.
   * Returns true when a binding was restored. Best-effort; implementations
   * must not throw.
   */
  restoreNativeBinding?(projectPath: string, sessionId: string, threadId: string): Promise<boolean>

  /**
   * Whether the driver's durable store still holds this session's record.
   *
   * A driver that keeps its sessions in app storage caches them in memory, so
   * `loadMessages` keeps answering from the cache even after the record is gone
   * and the failure only surfaces later, mid dispatch, as "CLI session is
   * unavailable". This asks the store itself, which is the only way to notice a
   * record another instance sharing this data root released. Drivers whose
   * sessions live outside app storage omit it.
   */
  hasSessionRecord?(projectPath: string, sessionId: string): Promise<boolean>

  /**
   * The session record this driver still holds for a thread, so the engine can
   * resume its native transcript after the thread moves back from another
   * harness. A harness switch is a branch, not a reset: the session parked by
   * the previous switch keeps its transcript and its provider prompt cache, so
   * resuming it is a cache read instead of a cold replay. Returns null when the
   * driver holds no parked session for the thread.
   */
  findThreadSession?(
    projectPath: string,
    threadId: string
  ): Promise<{ sessionId: string; lastMessageId?: string; native: boolean } | null>

  /**
   * Keep a session record (and its native transcript) on disk after the thread
   * moved to another harness, pruning the older parked records this driver
   * still holds for the same thread. The session's in-memory state is already
   * retired by the caller; this is only the durable side of parking.
   */
  parkThreadSession?(projectPath: string, threadId: string, sessionId: string): Promise<void>

  /**
   * Seed a freshly created session with the thread's edited history as a
   * native transcript, so the next turn resumes the real conversation instead
   * of replaying the mirror as a history recap. Returns true when the session
   * now natively holds history. No-ops on drivers without native transcripts.
   * Best-effort; must not throw.
   */
  prefillNativeSession?(
    projectPath: string,
    sessionId: string,
    messages: readonly AgentMessage[]
  ): Promise<boolean>

  /**
   * Load only the active turn beginning at a stable user-message id. Drivers
   * with an in-memory session should implement this so turn finalization never
   * rescans a conversation whose cost grows with thread age.
   */
  loadMessagesSince?(
    projectPath: string,
    sessionId: string,
    messageId: string
  ): Promise<AgentMessage[]>

  /** Abort the running turn in a session. */
  abort(projectPath: string, sessionId: string): Promise<void>

  /**
   * Abort the run of a thread that is moving to another instance.
   *
   * A move is not a user stop: the work continues elsewhere, so a harness that
   * can carry it (pi persists every nested worker as its own session) must stop
   * the run without ending the workers, and must leave their transcripts where
   * the adopting instance can reopen them. Drivers without this surface fall
   * back to `abort`.
   */
  abortForTransfer?(projectPath: string, sessionId: string): Promise<void>

  /**
   * Hand a thread's nested workers to the instance that is taking the thread
   * over, so they continue there instead of being abandoned.
   *
   * A move stops the run in the departing process, and for harnesses whose
   * workers are sessions inside that process (pi) the stop alone would end the
   * work. A driver that persists each worker as its own resumable session
   * implements this to publish the roster the adopting instance resumes from.
   *
   * Called on the adopting side before the thread's continuation is prompted,
   * so the workers are already running when the agent resumes. Best-effort:
   * a worker that cannot be published must never block the move.
   */
  /**
   * Register the sub-agent cards a resumed thread already shows.
   *
   * A thread adopted from another instance is rebuilt from the harness
   * transcript, which has the spawn tool call but no app-side card. Without the
   * cards the engine owns, a worker that settles afterwards has nothing to stamp
   * and its card spins forever.
   */
  prefillSubagentCards?(
    projectPath: string,
    sessionId: string,
    parts: readonly Extract<AgentPart, { type: 'subagent' }>[]
  ): void

  resumeHandedOffWorkers?(
    projectPath: string,
    sessionId: string,
    workers: readonly HandoffWorkerSession[]
  ): Promise<void>

  /**
   * Stop one delegated child (sub-agent) session without touching its parent.
   *
   * Harnesses that expose a child as an addressable session can just abort it.
   * Harnesses that keep children inside their own process (pi runs sub-agents
   * as nested in-process sessions) must implement this to reach them at all:
   * their `abort` only knows the root session, so calling `abort` with a child
   * id is a no-op and a stopped worker would keep running and editing files.
   */
  abortSubagent?(
    projectPath: string,
    parentSessionId: string,
    childSessionId: string
  ): Promise<void>

  /**
   * Forcefully stop the harness process backing a session (SIGTERM). Called when
   * the user explicitly confirms a forced close so a still-streaming local
   * project stops immediately instead of lingering after the app exits. Drivers
   * that own a per-session process (e.g. the OpenCode SSE server) implement
   * this to kill the process outright; the default `abort` already sends
   * SIGTERM for one-process-per-turn CLI drivers.
   */
  terminate?(projectPath: string, sessionId: string): Promise<void> | void

  /**
   * Restart transport state after the user re-authenticates a provider. This
   * is optional because most harnesses do not keep authenticated resident
   * processes that need to be rebuilt.
   */
  restartAfterAuthentication?(projectPath: string): Promise<void> | void

  /**
   * Tear down every resident transport this driver keeps so the next turn
   * spawns the harness binary currently on disk.
   *
   * CodeInOven holds long-lived harness processes (OpenCode's `serve`, Codex's
   * app-server daemon, Pi's per-session RPC client). A harness self-update
   * replaces the CLI on disk but not those processes, so without a restart the
   * app keeps talking to the build it started from   and the version probe, which
   * re-runs against the new binary, reports the update as applied while
   * sessions still run the old one. One-process-per-turn harnesses keep nothing
   * resident, so they implement this as "stop any in-flight turn process";
   * their next turn already spawns the new binary.
   *
   * Sessions persist in the harness's own store and are resumed after the
   * restart, so this is not a session reset. A turn that is mid-flight when a
   * forced restart runs loses its transport. Best-effort: the caller isolates
   * per-driver failures.
   */
  restartRuntime?(): Promise<void> | void

  /** List available providers and their models. */
  listProviders(projectPath: string): Promise<ProviderCatalog[]>

  /** Read the selected model's context metadata without full model discovery. */
  modelContext?(
    projectPath: string,
    modelId: string
  ): Promise<Pick<ProviderCatalog['models'][number], 'contextWindow' | 'contextWindows'> | null>

  /**
   * Cheap, spawn-free staleness fingerprint of the driver's provider-catalog
   * inputs (connected providers, auth state, configured model lists). The chat
   * engine compares it against the fingerprint recorded with the last cached
   * catalog and forces re-discovery when it drifts. Return `null` when the
   * driver cannot determine one reliably (the cache then keeps its normal TTL).
   */
  providerCatalogFingerprint?(): Promise<string | null>

  /**
   * Force the harness to re-fetch its own model catalog from upstream, so the
   * discovery that follows sees catalogs that are fresh at the source rather
   * than whatever the harness has cached locally. Called only for an explicit
   * user-triggered catalog refresh   never by a background or TTL-driven sweep  
   because it costs a network round trip per provider. Drivers that keep no
   * upstream catalog omit it.
   */
  refreshModelCatalog?(): Promise<void>

  /** List slash commands the harness exposes. */
  listCommands(projectPath: string): Promise<HarnessCommand[]>

  /** List exact model-visible tools when the harness exposes introspection. */
  listTools?(
    projectPath: string,
    providerId: string,
    modelId: string
  ): Promise<HarnessToolDefinition[]>

  /** Translate a provider-neutral utility plan into harness launch additions. */
  prepareUtilityRuntime?(request: UtilityRuntimePreparationRequest): Promise<UtilityRuntimeOverlay>

  /** Activate or clear a materialized utility overlay for one session turn. */
  applyPreparedUtilityRuntime?(
    projectPath: string,
    runtime: PreparedUtilityRuntime | null,
    sessionId: string
  ): Promise<void>

  /**
   * Resolve the utility kinds this harness actually supplies on this machine.
   *
   * `capabilities.nativeUtilities` is a static declaration and stays the default
   * answer. A harness whose native capability is an installed optional component
   * answers here instead, so a capability this machine does not have can never
   * suppress the app-owned equivalent: the utility registry drops its own version
   * of any capability a harness claims natively.
   */
  resolveNativeUtilities?(projectPath: string): Promise<UtilityKind[]>

  /**
   * Publish a turn-scoped endpoint for harness bridges that cannot receive a
   * per-turn launch overlay (shared or extension-backed harnesses). The payload
   * is written session-keyed by the driver; `null` clears any active endpoint
   * so turn-scoped tokens cannot be replayed after cleanup.
   */
  publishUtilityGatewayEndpoint?(
    projectPath: string,
    sessionId: string,
    endpoint: UtilityGatewayEndpoint | null
  ): Promise<void>

  /**
   * Publish the owning thread's plan and progress for checkpoint rebuilds.
   * Drivers that own their own checkpoint step (Pi) keep the snapshot in a
   * session-keyed file; every other harness ignores the call. `null` clears it,
   * so a thread with no plan can never inject a stale one into a rebuild.
   */
  publishCompactionContext?(
    projectPath: string,
    sessionId: string,
    context: CompactionFallbackContext | null
  ): Promise<void>

  /**
   * Start any session-specific transport needed by the prepared runtime before
   * prompt composition finishes. Implementations must keep this idempotent.
   */
  preparePromptTransport?(
    projectPath: string,
    sessionId: string,
    settings: ThreadSettings
  ): Promise<void>

  /** Read the harness's current authentication state without changing it. */
  getAuthStatus?(projectPath: string): Promise<HarnessAuthStatus>

  /**
   * Fetch the account's current quota telemetry on demand (rate-limit windows,
   * prepaid credits). Used by the battery popover so old threads   whose turns
   * predate quota capture   can still show live quota. Returns null when the
   * harness cannot report quota without a turn.
   *
   * `conversationSessionId` names the thread's own session. Context occupancy
   * belongs to ONE conversation, so a driver may report `contextUsed` only
   * when that exact session answered: every other live session in the process
   * holds somebody else's context and must never stand in for this thread.
   */
  readAccountUsage?(
    projectPath: string,
    providerId?: string,
    conversationSessionId?: string
  ): Promise<{
    rateLimits: AgentRateLimitWindow[]
    credits?: AgentUsageCredits
    bankedResets?: AgentBankedResets
    contextWindow?: number
    contextUsed?: number
    reauthenticationRequired?: boolean
  } | null>

  /**
   * Redeem one banked rate-limit reset credit, when the harness supports
   * banking (currently Codex). This is destructive and irreversible   it
   * resets the account's active usage windows and consumes one banked
   * credit. Returns the refreshed quota telemetry, or null if unsupported.
   */
  activateBankedReset?(projectPath: string): Promise<{
    rateLimits: AgentRateLimitWindow[]
    credits?: AgentUsageCredits
    bankedResets?: AgentBankedResets
  } | null>

  /** Build, but do not execute, an interactive login handoff. */
  beginLogin?(projectPath: string, options?: HarnessLoginOptions): Promise<HarnessLoginHandoff>

  /** Remove a harness credential only when explicitly supported by the driver. */
  logout?(projectPath: string, accountId?: string): Promise<void>

  /** Select a previously stored account only when the harness supports isolation. */
  activateAccount?(projectPath: string, accountId: string): Promise<void>

  /** Execute a slash command within a session. */
  runCommand(
    projectPath: string,
    sessionId: string,
    command: HarnessCommand,
    args: string,
    settings: ThreadSettings
  ): Promise<void>

  /** Compact the conversation context when supported by the harness. */
  compactSession?(projectPath: string, sessionId: string, settings: ThreadSettings): Promise<void>

  /**
   * Remove messages from the harness's own history in place, keeping the live
   * session and its native transcript.
   *
   * Returns true when the harness applied the trim natively; false when it
   * cannot (no transcript, or the two histories disagree), so the caller falls
   * back to discarding the session and replaying the remaining mirror into a
   * fresh one. A harness that never implemented this is that fallback by
   * definition.
   */
  trimSessionHistory?(
    projectPath: string,
    sessionId: string,
    kept: readonly AgentMessage[]
  ): Promise<boolean>

  /**
   * Move one session to a host process of its own, resuming the same native
   * transcript there. A harness whose runtime is one shared host implements
   * this so a busy or crowded host can hand a session off without losing its
   * history. Harnesses that cannot move sessions simply omit it.
   */
  moveSessionToHost?(
    projectPath: string,
    sessionId: string
  ): Promise<{ hostPid: number | null; nativeSessionId: string }>

  /**
   * Reconcile harness-side durable state (for example auto-compactions pi
   * wrote to its session transcript without emitting reportable events) with
   * the mirrored session. Best-effort backstop for finalization gaps: the
   * engine calls it when a session settled without driver finalization so
   * recovered state is persisted before the next turn replays history.
   */
  reconcileSession?(projectPath: string, sessionId: string): Promise<void>

  /**
   * The message that owns the current turn's answer, as recorded when the
   * harness itself nudged the agent to reconcile a lagging task list inside the
   * same turn (see `capabilities.handlesTaskReconcile`).
   *
   * The app must not let that exchange pass for a new answer: the nudge only asks
   * the agent to publish the corrected list. The engine reads this id to decide
   * whether the text written after it is the turn's answer or a bookkeeping reply
   * that belongs in the working trace. Undefined when the turn had no such nudge.
   */
  taskReconcileAnswerId?(sessionId: string): string | undefined

  /**
   * Reply to a pending permission request. When `message` is provided alongside a
   * `reject` reply it is delivered to the harness as corrective feedback so the
   * model can continue the current turn instead of the turn being killed.
   */
  replyPermission(
    projectPath: string,
    requestId: string,
    reply: PermissionReply,
    message?: string,
    sessionId?: string
  ): Promise<void>

  /** Reply to a pending question request with user answers. */
  replyToQuestion(
    projectPath: string,
    sessionId: string,
    requestId: string,
    answers: string[][]
  ): Promise<void>

  /** Reject a pending question request without answering it. */
  rejectQuestion(projectPath: string, sessionId: string, requestId: string): Promise<void>

  /** List provider-held pending questions for restart/reconnect recovery. */
  listPendingQuestions(projectPath: string): Promise<AgentQuestionRequest[]>

  /** Register the callback that receives streaming AgentEvents. */
  onEvent(callback: AgentEventCallback): void

  /** Mark owned subprocesses as intentionally stopping before the process registry kills them. */
  prepareForProcessCleanup?(): void | Promise<void>

  /** Tear down all pooled resources (called on app quit). */
  dispose(): void
}

/** Result of asking one process to release a native session it may own. */
export type IdleNativeSessionReleaseResult =
  | { owner: false; released: false }
  | { owner: true; released: true }
  | { owner: true; released: false; reason: string }

/**
 * Verdict of the read-only hand-off probe, taken before any run is stopped.
 *
 * `blocked` is a promise about this process only: it means the writer cannot be
 * released here right now, so a transfer must be refused while the run is still
 * alive. A driver that holds no writer at all reports `blocked: false`, because
 * there is nothing here for a hand-off to wait on.
 */
export type IdleNativeSessionHandOffProbe = { blocked: false } | { blocked: true; reason: string }

/** Main-process observer used by drivers to attribute process trees to sessions. */
export interface AgentProcessObserver {
  /**
   * Register a harness root process. `sessionId` may be omitted for app-wide
   * roots (e.g. the shared opencode server) that are not tied to one thread.
   */
  watchProcess(
    sessionId: string | undefined,
    pid: number | undefined,
    command: string,
    cwd: string,
    /**
     * `background-command` marks a command the harness backgrounded inside its
     * own process: the thread's turn is over but the command still runs, and the
     * harness wakes the thread when it ends. The window lists it so the app does
     * not read as finished while real work continues.
     */
    role?: 'background-command'
  ): void
  /** Stop reporting a watched pid whose command finished on its own. */
  unwatchProcess?(pid: number): void
}
