import { type IncomingMessage, type ServerResponse } from 'http'
import type {
  ResolvedUtility,
  UtilityDefinition,
  McpUtilityConfig,
  UtilityKind
} from '../../../lib/types'
import { UTILITY_KIND_VALUES } from '../../../lib/types'
import { isUnrestrictedLevel } from '../../../lib/permission-level'
import { APP_DESIGN_UTILITY_ID, APP_VIDEO_UTILITY_ID } from '../../../lib/utility-ids'
import { simulationPlatform } from '../../../lib/simulation-tools'
import { isCuaDaemonTransportFailure } from '../cua-bridge-service'
import { designGroupBriefing } from '../../design/design-group-service'
import { designSessionBriefing } from '../cio-design-prompt'
import { videoSessionBriefing } from '../cio-video-prompt'
import {
  ASK_USER_TOOL_NAME,
  ASK_SECRET_TOOL_NAME,
  GATEWAY_TOOLS,
  UTILITY_SEARCH_TOOL_NAME,
  UTILITY_ACTIVATE_TOOL_NAME,
  UTILITY_INVOKE_TOOL_NAME,
  UTILITY_DOCS_TOOL_NAME,
  UTILITY_MANAGE_TOOL_NAME,
  UTILITY_DIAGNOSTICS_TOOL_NAME,
  UTILITY_SUGGEST_TOOL_NAME,
  PROCESS_LIST_TOOL_NAME,
  PROCESS_START_TOOL_NAME,
  PROCESS_STOP_TOOL_NAME,
  SESSION_ENVIRONMENT_ROUTE,
  ENV_PROBE_ROUTE,
  ENV_RUN_ROUTE,
  ENV_RUN_TOOL_NAME,
  PROPOSE_MEMORY_TOOL_NAME,
  GET_MEMORIES_TOOL_NAME
} from '../../../lib/gateway-tools'
import {
  addedEnvironment,
  runAgentEnvCommand,
  streamAgentEnvRun
} from '../../secrets/agent-env-run'
import { buildProcessEnvironmentAsync } from '../../drivers/cli-environment'
import { isAbsolute, relative, resolve } from 'node:path'
import { agentEnvRunCommand } from '../../secrets/agent-env-launcher'
import { envLauncherScriptPath } from '../utility-orchestration/utility-gateway-scripts'
import {
  ORCHESTRATION_ANSWER_TOOL_NAME,
  ORCHESTRATION_DISPATCH_TOOL_NAME,
  ORCHESTRATION_STATUS_TOOL_NAME,
  ORCHESTRATION_CONTINUE_TOOL_NAME,
  ORCHESTRATION_TARGETS_TOOL_NAME
} from '../../../lib/orchestration-tools'
import {
  DON_ANSWER_TEAMMATE_TOOL_NAME,
  DON_CREATE_ASSISTANT_TOOL_NAME,
  DON_USER_NAME_TOOL_NAME,
  GROUP_CHAT_REPLY_TOOL_NAME,
  type DonToolOperation
} from '../../../lib/don-tools'
import {
  APP_CONTROL_CALL_TOOL_NAME,
  APP_CONTROL_CATALOG_TOOL_NAME
} from '../../../lib/app-control-tools'
import {
  CREATE_ACHIEVEMENT_TOOL_NAME,
  CREATE_ASSIGNMENT_TOOL_NAME,
  CREATE_BRAINSTORM_TOOL_NAME,
  CREATE_PRD_TOOL_NAME,
  CREATE_SPEC_TOOL_NAME,
  type EngineeringToolOperation
} from '../../../lib/engineering-tools'
import { PAWN_AGENT_TOOL_NAME } from '../../../lib/pawn-tools'
import { EXT_SIMULATION_TOOL_NAME } from '../../../lib/simulation-tools'
import { currentWorkRoot, currentWorkRoots } from '../../design/work-roots-state'
import { gatewayStructuredResult } from '../../../lib/image-payload'
import {
  budgetGatewayOutput,
  type GatewayOutputMeasurement
} from '../utility-orchestration/utility-gateway-output'
import {
  GatewayPageStore,
  heldPageResult,
  pageOversizedResult,
  readPageRequest
} from '../utility-orchestration/utility-gateway-pager'
import { acquireCuaSnapshotLease } from '../cua-snapshot-lease'
import {
  cuaRefusal,
  cuaSnapshotView,
  reanchorCuaAction,
  type CuaSnapshotView
} from '../../../lib/cua-driver'
import { ThreadRepo } from '../../database/repositories/thread-repo'
import { DesignRepo } from '../../database/repositories/design-repo'
import { ProjectRepo } from '../../database/repositories/project-repo'
import { type McpClient } from '../../agents/mcp-stdio-client'
import {
  agentQuestionGatewayResult,
  normalizeAgentQuestionGatewayInput
} from '../../../lib/agent-question-request'
import { Logger } from '../../system/logger'
import { UTILITY_EVENTS_LOG_FILE, dailyLogRelativePath } from '../../system/log-paths'
import {
  BRAINSTORM_ALIGNMENT_UTILITY_ID,
  brainstormAlignmentUtility
} from '../../../lib/brainstorm/brainstorm-alignment'
import {
  ASSISTANT_AUTHORING_UTILITY_ID,
  assistantAuthoringUtility
} from '../../../lib/assistant-authoring'
import { ASSISTANT_REPORT_UTILITY_ID, assistantReportUtility } from '../../../lib/assistant-reports'
import {
  UtilityScopeFootprintService,
  type UtilityScopeFootprintDeps
} from '../utility-scope-footprint'
import { normalizeCapability } from '../utility-orchestration/utility-search'
import {
  type ThreadBankEntry,
  forgetUtility,
  reconcileActivated
} from '../utility-orchestration/utility-turn-state'
import { readJsonBody } from '../utility-orchestration/utility-input'
import { credentialEnvironment as resolveCredentialEnvironment } from '../mcp-connection'
import {
  CUA_UTILITY_ID,
  ELIGIBILITY_REFRESH_INTERVAL_MS,
  THREAD_BANK_DESCRIPTION_LIMIT,
  THREAD_BANK_DIRECTORY,
  THREAD_BANK_MAX_ENTRIES,
  agentCursorPoint
} from '../utility-orchestration-service'
import type {
  AppControlOperation,
  AuthoredWorkSessionRecorder,
  GatewayBridgeHandler,
  OrchestrationToolOperation,
  TurnState,
  UtilityTurnRequest
} from '../utility-orchestration-service'
import type { UtilityOrchestrationService } from '../utility-orchestration-service'

/** UtilityOrchestrationService orchestration: one concern, moved verbatim from the composition root. */
export class UtilityOrchestrationServiceOrchestration {
  /**
   * The turns that have actually read the assistant roster.
   *
   * Hiring is the one call that must never happen blind: a teammate already on the
   * team cannot be hired over, and a model that skipped the roster has no way to
   * know that. The gate is per turn object, not per session, because a session
   * outlives a turn and a roster read from ten turns ago says nothing about who is
   * on the team now. Nothing is remembered past the turn: the set is weak, so the
   * proof dies with the turn that produced it.
   */
  private readonly rosterReadTurns = new WeakSet<TurnState>()

  /**
   * The payloads held for paging.
   *
   * One store for the app rather than one per turn: a page is usually asked for
   * after time has passed, and a reference that died with its turn would refuse
   * exactly the read it was made for. The store bounds itself by document count
   * and total characters, and refuses a reference outside the thread it was held
   * for.
   */
  private readonly pagedText = new GatewayPageStore()

  constructor(private readonly host: UtilityOrchestrationService) {}

  /**
   * Install folders for scoped utilities, built on first use.
   *
   * A bundle the agent installs can be scoped to a project or a thread, and a
   * scoped capability is installed as a real folder in that scope. The app-wide
   * installer is built here from the database so this service needs nothing
   * handed to it, and a session with no database (a disposable one) simply skips
   * the disk step rather than failing the install.
   */
  footprint(): UtilityScopeFootprintService | null {
    if (this.host.scopeFootprintResolved) return this.host.scopeFootprint
    this.host.scopeFootprintResolved = true
    const database = this.host.database
    if (!database) return null
    const deps: UtilityScopeFootprintDeps = {
      resolveProjectPath: async (projectId) =>
        (await new ProjectRepo(database).getViaWorker(projectId))?.path ?? null,
      listProjectPaths: async () =>
        (await new ProjectRepo(database).listViaWorker())
          .filter((project) => project.source !== 'ssh' && project.path)
          .map((project) => ({ id: project.id, path: project.path }))
    }
    this.host.scopeFootprint = new UtilityScopeFootprintService(this.host.storage, deps)
    return this.host.scopeFootprint
  }

  /** Derive the route → handler map from `GATEWAY_TOOLS`, failing fast if a
   *  catalog tool has no bridge handler so drift surfaces at startup, not at
   *  runtime. */
  buildBridgeHandlers(): ReadonlyMap<string, GatewayBridgeHandler> {
    const handlers = new Map<string, GatewayBridgeHandler>()
    for (const tool of GATEWAY_TOOLS) {
      const handler = this.bridgeHandlerFor(tool.name)
      if (!handler) {
        throw new Error(`Utility gateway tool "${tool.name}" has no bridge handler`)
      }
      handlers.set(tool.route, handler)
    }
    return handlers
  }

  /**
   * Routes whose result travels as a structured payload as well as text.
   *
   * Read from the catalog rather than listed here, so a tool that declares an
   * `outputSchema` is answered in the shape that schema promises and no surface
   * can drift: a script resolves these calls to fields, a model reads the text.
   */
  buildStructuredRoutes(): ReadonlySet<string> {
    return new Set(
      GATEWAY_TOOLS.filter((tool) => tool.outputSchema !== undefined).map((tool) => tool.route)
    )
  }

  bridgeHandlerFor(name: string): GatewayBridgeHandler | null {
    switch (name) {
      case UTILITY_SEARCH_TOOL_NAME:
        return (state, input) => this.host.units['capability-invoke'].search(state, input)
      case UTILITY_ACTIVATE_TOOL_NAME:
        return (state, input) => this.host.units['capability-invoke'].activate(state, input)
      case UTILITY_INVOKE_TOOL_NAME:
        return (state, input) => this.host.units['capability-invoke'].invoke(state, input)
      case UTILITY_DOCS_TOOL_NAME:
        return (state, input) => this.host.units['capability-invoke'].docsLookup(state, input)
      case UTILITY_MANAGE_TOOL_NAME:
        return (state, input) => this.host.units['capability-invoke'].manage(state, input)
      case UTILITY_DIAGNOSTICS_TOOL_NAME:
        return (state, input) => this.host.units['diagnostics'].runDiagnostics(state, input)
      case PROCESS_LIST_TOOL_NAME:
        return (state, input) => this.host.units['processes'].run(state, input, 'list')
      case PROCESS_START_TOOL_NAME:
        return (state, input) => this.host.units['processes'].run(state, input, 'start')
      case PROCESS_STOP_TOOL_NAME:
        return (state, input) => this.host.units['processes'].run(state, input, 'stop')
      case ASK_USER_TOOL_NAME:
        return (state, input) => this.askUser(state, input)
      case ASK_SECRET_TOOL_NAME:
        return (state, input) => this.askSecret(state, input)
      case ENV_RUN_TOOL_NAME:
        return (state, input) => this.envRunTool(state, input)
      case UTILITY_SUGGEST_TOOL_NAME:
        return (state, input) => this.host.units['capability-invoke'].suggestUtility(state, input)
      case ORCHESTRATION_TARGETS_TOOL_NAME:
        return (state, input) => this.orchestrate(state, input, 'targets')
      case ORCHESTRATION_DISPATCH_TOOL_NAME:
        return (state, input) => this.orchestrate(state, input, 'dispatch')
      case ORCHESTRATION_STATUS_TOOL_NAME:
        return (state, input) => this.orchestrate(state, input, 'status')
      case ORCHESTRATION_CONTINUE_TOOL_NAME:
        return (state, input) => this.orchestrate(state, input, 'continue')
      case ORCHESTRATION_ANSWER_TOOL_NAME:
        return (state, input) => this.orchestrate(state, input, 'answer')
      case DON_USER_NAME_TOOL_NAME:
        return (state, input) => this.don(state, input, 'user-name')
      case GROUP_CHAT_REPLY_TOOL_NAME:
        return (state, input) => this.don(state, input, 'reply-in-chat')
      case DON_CREATE_ASSISTANT_TOOL_NAME:
        return (state, input) => this.don(state, input, 'create-assistant')
      case DON_ANSWER_TEAMMATE_TOOL_NAME:
        return (state, input) => this.don(state, input, 'answer-teammate')
      case APP_CONTROL_CATALOG_TOOL_NAME:
        return (state, input) => this.appControl(state, input, 'catalog')
      case APP_CONTROL_CALL_TOOL_NAME:
        return (state, input) => this.appControl(state, input, 'call')
      case PROPOSE_MEMORY_TOOL_NAME:
        return (state, input) => this.proposeMemory(state, input)
      case GET_MEMORIES_TOOL_NAME:
        return (state, input) => this.getMemories(state, input)
      case CREATE_BRAINSTORM_TOOL_NAME:
        return (state, input) => this.engineering(state, input, 'brainstorm')
      case CREATE_PRD_TOOL_NAME:
        return (state, input) => this.engineering(state, input, 'prd')
      case CREATE_SPEC_TOOL_NAME:
        return (state, input) => this.engineering(state, input, 'spec')
      case CREATE_ASSIGNMENT_TOOL_NAME:
        return (state, input) => this.engineering(state, input, 'assignment')
      case CREATE_ACHIEVEMENT_TOOL_NAME:
        return (state, input) => this.engineering(state, input, 'achievement')
      case PAWN_AGENT_TOOL_NAME:
        return (state, input) => this.pawn(state, input)
      case EXT_SIMULATION_TOOL_NAME:
        return (state, input) => this.simulation(state, input)
      default:
        return null
    }
  }

  /**
   * Register what the app does when an agent picks up an authored-work
   * capability.
   *
   * Activating `cio:design` or `cio:video` is an agent entering that session,
   * whether or not the user typed the tag for it. The app records the kind the
   * moment that happens, which is what docks the coordinator board while the
   * work is being made rather than at the first preview, and what keeps the
   * thread's later turns inside the session. The engine supplies this because it
   * owns the thread rows and their broadcasts.
   */
  setAuthoredWorkSessionRecorder(recorder: AuthoredWorkSessionRecorder | null): void {
    this.host.authoredWorkSessionRecorder = recorder
  }

  /**
   * Run one pawn agent operation for the turn that asked for it.
   *
   * The executor owns thread creation, model resolution and turn completion, so
   * this handler only forwards the call with the turn it belongs to. A missing
   * executor means the feature is unavailable in this deployment, reported
   * plainly rather than as an empty result.
   */
  async pawn(state: TurnState, input: Record<string, unknown>): Promise<unknown> {
    const executor = this.host.pawnExecutor
    if (!executor) throw new Error('Pawn agents are unavailable in this deployment')
    return executor(input, {
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId
    })
  }

  /**
   * Put the device this turn is working on in front of the user.
   *
   * The call is a notification, never device control: the panel is told which
   * target to mirror and how to name it in the answer, and the agent keeps driving
   * the device with its own tools. The display module is imported here rather than
   * at the top so a session that never mirrors anything never loads a capture
   * adapter.
   */
  async simulation(state: TurnState, input: Record<string, unknown>): Promise<unknown> {
    const platform = simulationPlatform(input.platform)
    if (platform === null) {
      // A model that names the device instead of the platform is not an error the
      // person should see as "invalid arguments": it is answered with the values
      // that are accepted, so the agent can correct itself in the same turn.
      return {
        ok: false,
        available: [],
        message: `ext_simulation needs platform "android" or "ios", not "${String(input.platform ?? '')}". Use "ios" for a simulator and "android" for an emulator or attached device.`
      }
    }
    const device = typeof input.device === 'string' ? input.device.trim() : ''
    const { displayRequests } = await import('../../display/display-requests')
    if (input.close === true) return displayRequests.release(state.request.threadId)
    return displayRequests.request({
      platform,
      ...(device.length > 0 ? { device } : {}),
      threadId: state.request.threadId,
      projectId: state.request.projectId
    })
  }

  /**
   * Queue one persistent-memory proposal for the turn that asked for it.
   *
   * The model proposes during its turn; the executor owns validation against the
   * thread's memory context and queues the proposal for user approval. A missing
   * executor means the feature is unavailable in this deployment, reported
   * plainly rather than as an empty result.
   */
  async proposeMemory(state: TurnState, input: Record<string, unknown>): Promise<unknown> {
    const executor = this.host.memoryProposalExecutor
    if (!executor) throw new Error('Memory proposals are unavailable in this deployment')
    return executor(input, {
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId
    })
  }

  /** List and search the memories visible to the turn that asked for it. */
  async getMemories(state: TurnState, input: Record<string, unknown>): Promise<unknown> {
    const executor = this.host.memoryRetrievalExecutor
    if (!executor) throw new Error('Memory retrieval is unavailable in this deployment')
    return executor(input, {
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId
    })
  }

  /**
   * Run one engineering artifact operation for the turn that asked for it.
   *
   * The executor owns the engines and the review gates, so this handler only
   * forwards the operation with the turn it belongs to. A missing executor means
   * the app was built without them, reported plainly rather than as an empty
   * result.
   */
  async engineering(
    state: TurnState,
    input: Record<string, unknown>,
    operation: EngineeringToolOperation
  ): Promise<unknown> {
    const executor = this.host.engineeringExecutor
    if (!executor) throw new Error('Engineering artifact tools are unavailable in this deployment')
    return executor(operation, input, {
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId
    })
  }

  /**
   * Run one app-control operation for the turn that asked for it.
   *
   * The executor owns the channel list and the guardrails, so this handler only
   * forwards the operation with the turn it belongs to. A missing executor means
   * the app was built without app control, reported plainly rather than as an
   * empty result.
   */
  async appControl(
    state: TurnState,
    input: Record<string, unknown>,
    operation: AppControlOperation
  ): Promise<unknown> {
    const executor = this.host.appControlExecutor
    if (!executor) throw new Error('App control is unavailable in this deployment')
    const context = {
      projectId: state.request.projectId,
      projectPath: state.request.projectPath,
      threadId: state.request.threadId,
      permissionLevel: state.request.permissionLevel
    }
    return operation === 'catalog'
      ? executor.catalog(input, context)
      : executor.call(input, context)
  }

  /**
   * Run one orchestration operation for the turn that asked for it.
   *
   * The executor owns the ids and the guardrails, so this handler only forwards
   * the operation with the turn it belongs to. A missing executor means the app
   * was built without orchestration, which is a deployment fault rather than a
   * model error, so it says so plainly instead of returning an empty result.
   */
  async orchestrate(
    state: TurnState,
    input: Record<string, unknown>,
    operation: OrchestrationToolOperation
  ): Promise<unknown> {
    const executor = this.host.orchestrationExecutor
    if (!executor) throw new Error('Orchestration is unavailable in this deployment')
    // Reading the roster is the check every hire depends on, so the turn that read
    // it is remembered here, where the Don tools can ask whether it happened.
    if (operation === 'targets') this.rosterReadTurns.add(state)
    return executor(operation, input, {
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId
    })
  }

  /**
   * Run one of Don's own operations for the turn that asked for it.
   *
   * The executor owns the assistant roster, the thread a delegation runs on and
   * the name the user chose, so this handler only forwards the operation with the
   * turn it belongs to. A missing executor means the app was built without the
   * orchestrator, which is a deployment fault rather than a model error, so it says
   * so plainly instead of returning an empty result.
   */
  async don(
    state: TurnState,
    input: Record<string, unknown>,
    operation: DonToolOperation
  ): Promise<unknown> {
    const executor = this.host.donExecutor
    if (!executor) throw new Error('The orchestrator is unavailable in this deployment')
    // A hire without the roster read first is the one outcome this app refuses:
    // the work may already belong to an assistant nobody looked at.
    if (operation === 'create-assistant' && !this.rosterReadTurns.has(state)) {
      throw new Error(
        'Read cio_orchestrate_targets on this turn first and check whether one of the existing assistants can take the work. Only hire when none of them fits.'
      )
    }
    return executor(operation, input, {
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId
    })
  }

  /** True when the harness already performs computer-use, so the Cua Driver MCP
   *  utility must stay hidden from it. */
  hasNativeComputerUse(request: UtilityTurnRequest): boolean {
    return request.nativeCapabilities.map(normalizeCapability).includes('computer_use')
  }

  /** Whether the executing model sees images itself, so the image descriptor
   *  must stay out of this turn's reachable utilities. A capability lookup that
   *  fails keeps the descriptor reachable rather than hiding a capability the
   *  turn may legitimately need. */
  async executingModelVisionCapable(request: UtilityTurnRequest): Promise<boolean> {
    if (!request.resolveExecutingModelVisionCapable) return false
    try {
      return await request.resolveExecutingModelVisionCapable()
    } catch (error) {
      Logger.dev('Executing-model vision capability lookup failed:', error)
      return false
    }
  }

  /**
   * Resolve the utilities one turn may reach, from the registry plus the
   * interview-bound brainstorm capability. Shared by turn start and the mid-turn
   * refresh, so a utility installed while the turn runs becomes searchable and
   * activatable without waiting for the next turn, and the two paths cannot drift.
   */
  async resolveEligibleUtilities(request: UtilityTurnRequest): Promise<ResolvedUtility[]> {
    let eligible = await this.host.registry.resolve({
      harnessId: request.harnessId,
      projectId: request.projectId,
      threadId: request.threadId,
      nativeCapabilities: request.nativeCapabilities,
      includeOnDemand: true
    })
    // These capabilities are bound to the live turn, never installed globally.
    eligible = eligible.filter(
      ({ utility }) =>
        utility.id !== BRAINSTORM_ALIGNMENT_UTILITY_ID &&
        utility.id !== ASSISTANT_AUTHORING_UTILITY_ID &&
        utility.id !== ASSISTANT_REPORT_UTILITY_ID
    )
    if (request.saveBrainstormNotes) {
      eligible.push(
        brainstormAlignmentUtility(request.harnessId, request.projectId, request.threadId)
      )
    }
    if (request.saveAssistantCheckpoint) {
      eligible.push(
        assistantAuthoringUtility(request.harnessId, request.projectId, request.threadId)
      )
    }
    if (request.saveAssistantReport) {
      eligible.push(assistantReportUtility(request.harnessId, request.projectId, request.threadId))
    }
    if (this.hasNativeComputerUse(request)) {
      // Existing registries may predate the computer-use capability binding,
      // so enforce the native preference by stable utility identity too.
      eligible = eligible.filter(({ utility }) => utility.id !== CUA_UTILITY_ID)
    }
    // A model that can already see images must never see the image descriptor:
    // announcing it invites the model to call it, which is exactly the
    // false-positive report path the app's vision record exists to prevent.
    if (await this.executingModelVisionCapable(request)) {
      eligible = eligible.filter(({ utility }) => utility.kind !== 'image_descriptor')
    }
    // Stamp the thread's permission level onto the Cua Driver MCP utility so
    // its launch environment always matches how this thread runs tools.
    for (const entry of eligible) {
      if (entry.utility.id !== 'cio:cua-driver') continue
      const config = entry.utility.config as McpUtilityConfig
      config.environment = {
        ...config.environment,
        ...(isUnrestrictedLevel(request.permissionLevel)
          ? { CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: 'true' }
          : { CUA_DRIVER_DISABLE_UNRESTRICTED: 'true' })
      }
    }
    return eligible
  }

  /**
   * Time one unit of turn-utility preparation into the dispatching turn's clock.
   *
   * An untimed caller (a refresh, a test, an isolated session) simply runs the
   * work: the clock is a diagnostic, never a dependency.
   */
  timed<T>(request: UtilityTurnRequest, step: string, work: Promise<T>): Promise<T> {
    return request.telemetry ? request.telemetry.step(step, work) : work
  }

  async dispose(): Promise<void> {
    await Promise.all(
      [...this.host.turns.keys()].map((id) => this.host.units['turn-runtime'].cleanupTurn(id))
    )
    await this.host.units['gateway-endpoints'].closeGatewayServer()
  }

  // ─── Thread utilities bank — durable per-thread bookkeeping ─────────────

  /** Bank file path for one thread; rejects anything path-like. */
  bankPath(threadId: string): string {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)) {
      throw new Error('Invalid thread id for the utilities bank')
    }
    return `${THREAD_BANK_DIRECTORY}/${threadId}.json`
  }

  /** Load the persisted bank for one thread; corrupt or missing files read as empty. */
  async loadThreadBank(threadId: string): Promise<ThreadBankEntry[]> {
    try {
      const raw = await this.host.storage.readRaw(this.bankPath(threadId))
      if (!raw) return []
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed
        .flatMap((value: unknown) => {
          if (typeof value !== 'object' || value === null) return []
          const record = value as Record<string, unknown>
          const id = record['id']
          const name = record['name']
          const kind = record['kind']
          const description = record['description']
          if (
            typeof id !== 'string' ||
            typeof name !== 'string' ||
            typeof kind !== 'string' ||
            !UTILITY_KIND_VALUES.includes(kind as UtilityKind) ||
            typeof description !== 'string'
          ) {
            return []
          }
          return [
            {
              id,
              name,
              kind: kind as UtilityKind,
              description: description.slice(0, THREAD_BANK_DESCRIPTION_LIMIT)
            }
          ]
        })
        .slice(0, THREAD_BANK_MAX_ENTRIES)
    } catch (error) {
      Logger.dev('Thread utilities bank could not be read:', error)
      return []
    }
  }

  /** Persist the bank for one thread; serialized per thread to avoid clobbering. */
  async saveThreadBank(threadId: string, entries: ThreadBankEntry[]): Promise<void> {
    const previous = this.host.bankWrites.get(threadId) ?? Promise.resolve()
    const next = previous
      .then(() => this.host.storage.writeRaw(this.bankPath(threadId), JSON.stringify(entries)))
      .catch((error: unknown) => Logger.dev('Thread utilities bank write failed:', error))
    this.host.bankWrites.set(threadId, next)
    await next
  }

  /**
   * Record one utility in its thread's bank the first time it is activated.
   * Transient per-turn capabilities (the gateway itself, interview-bound
   * alignment notes, the getting-started checkpoint, and a run's report) are
   * never banked.
   */
  async registerThreadBankEntry(state: TurnState, utility: UtilityDefinition): Promise<void> {
    if (
      utility.id.startsWith('cio:utility-gateway:') ||
      utility.id === BRAINSTORM_ALIGNMENT_UTILITY_ID ||
      utility.id === ASSISTANT_AUTHORING_UTILITY_ID ||
      utility.id === ASSISTANT_REPORT_UTILITY_ID
    ) {
      return
    }
    const threadId = state.request.threadId
    const bankEntry: ThreadBankEntry = {
      id: utility.id,
      name: utility.name,
      kind: utility.kind,
      description: utility.description.slice(0, THREAD_BANK_DESCRIPTION_LIMIT)
    }
    // Register the entry for this turn too, so a search later in the same turn
    // already reports the utility it just activated as banked.
    state.bank.set(utility.id, bankEntry)
    const entries = await this.loadThreadBank(threadId)
    if (entries.some((entry) => entry.id === utility.id)) return
    entries.push(bankEntry)
    await this.saveThreadBank(threadId, entries.slice(-THREAD_BANK_MAX_ENTRIES))
  }

  /** Drop one thread's bank; called when the thread itself is deleted. */
  async deleteThreadBank(threadId: string): Promise<void> {
    try {
      await this.host.storage.remove(this.bankPath(threadId))
    } catch {
      // A missing file is the desired end state; nothing to report.
    }
  }

  /** Project id → name map used to label diagnostic thread results. */
  async projectNames(): Promise<Map<string, string>> {
    if (!this.host.database) return new Map()
    try {
      const projects = await new ProjectRepo(this.host.database).list()
      return new Map(projects.map((project) => [project.id, project.name]))
    } catch {
      return new Map()
    }
  }

  /**
   * Collect one or more secrets from the user on the agent's behalf.
   *
   * The executor owns the card, the waiting and the storing; this handler owns
   * the tool contract. It returns the environment variable names   plus the
   * owner-only file paths for plain secrets   and never a value. The reserved
   * `environment` field is attached only for a transport that applies it to its
   * own process, and every MCP transport strips it before the result reaches a
   * model.
   */
  /**
   * Ask the user structured questions through the app's full question card.
   *
   * The gateway call stays open while the card is on screen, so the model
   * receives the user's real answers as the tool result and continues in the
   * same turn. Harness-native question tools are preferred only when this tool
   * is unavailable, because their schemas cannot carry rich option descriptions
   * or visual direction samples.
   */
  async askUser(state: TurnState, input: Record<string, unknown>): Promise<unknown> {
    const executor = this.host.agentQuestionExecutor
    if (!executor) throw new Error('Agent questions are unavailable in this deployment')
    const questions = normalizeAgentQuestionGatewayInput(input)
    const resolution = await executor(questions, {
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId
    })
    return agentQuestionGatewayResult(questions, resolution)
  }

  async askSecret(state: TurnState, input: Record<string, unknown>): Promise<unknown> {
    const executor = this.host.secretRequestExecutor
    if (!executor) throw new Error('Secret collection is unavailable in this deployment')
    const resolution = await executor(input, {
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId
    })
    // Credential metadata and connected MCP clients are snapshots. A key
    // collected mid-turn must replace both before the next utility call.
    const boundUtilityIds = new Set(
      resolution.secrets.flatMap((secret) => (secret.boundUtilityId ? [secret.boundUtilityId] : []))
    )
    for (const turn of this.host.turns.values()) {
      const affected = [...boundUtilityIds].filter(
        (utilityId) => turn.state.eligible.has(utilityId) || turn.state.activated.has(utilityId)
      )
      if (affected.length === 0) continue
      for (const utilityId of affected) {
        // Let a connection already being established settle before retiring
        // it, so it cannot restore a client carrying the previous credential.
        const connecting = turn.state.connecting.get(utilityId)
        if (connecting) await connecting.catch(() => undefined)
        turn.state.activated.delete(utilityId)
        await this.releaseUtility(turn.state, utilityId)
      }
      // Preserve bank entries: the next invocation reconnects lazily using
      // the updated definition without asking the agent to activate again.
      await this.refreshEligible(turn.state, { force: true })
    }
    const sharedNote = `Each value is stored in the encrypted device vault. Reference it only at its target: \`$ENVIRONMENT_VARIABLE\` in a command, or \`"$(cat secret_path)"\` for a value you interpolate. Never print, echo, log, or read a secret, and never paste one into chat.`
    const secretEntries = resolution.secrets.map((secret) => ({
      label: secret.label,
      environment_variable: secret.environmentVariable,
      ...(secret.secretPath ? { secret_path: secret.secretPath } : {}),
      ...(secret.boundUtilityId ? { bound_to_utility: secret.boundUtilityId } : {}),
      ...(secret.reusedFrom ? { reused_from: secret.reusedFrom } : {})
    }))
    const result: Record<string, unknown> =
      resolution.status === 'dismissed'
        ? {
            status: 'dismissed',
            message:
              'The user dismissed the secret request without providing a value. Continue without it, and ask again only if the secret is essential.'
          }
        : resolution.status === 'alternative'
          ? {
              status: 'alternative',
              message:
                'The user answered with an instruction instead of a value. This is an answer, not a dismissal: do not ask for the same secret again in this turn. Follow the instruction and continue.',
              user_instruction: resolution.alternative,
              secrets: secretEntries,
              ...(resolution.unresolved?.length
                ? {
                    unresolved_environment_variables: resolution.unresolved,
                    unresolved_note:
                      'Nothing was exposed for these names. Continue with the user instruction. If one of them is already defined in your own environment, use it directly and never print, echo, or log it; otherwise take a different route or say plainly what is missing.'
                  }
                : {}),
              note: sharedNote
            }
          : {
              status: 'set',
              message: 'Secret set, you may proceed.',
              secrets: secretEntries,
              note: sharedNote
            }
    // A reused value must reach the session environment exactly like a pasted
    // one, which is what a user answering "this key was already supplied" needs.
    if (input['apply_environment'] !== true || resolution.secrets.length === 0) return result
    // Only an in-process gateway transport asks for this, and it applies the map
    // to its own session environment before the result is shown to the model.
    return {
      ...result,
      environment: Object.fromEntries(
        resolution.secrets.map((secret) => [secret.environmentVariable, secret.value])
      )
    }
  }

  /**
   * The values an in-process transport applies to its own session environment:
   * the project's ENV files and this thread's secrets. Names only ever reach
   * the model through the files it reads, never through this response.
   */
  private async sessionEnvironment(
    state: TurnState,
    input?: unknown
  ): Promise<{ environment: Record<string, string> }> {
    const executor = this.host.sessionEnvironmentExecutor
    if (!executor) return { environment: {} }
    const body =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    const cwd = typeof body['cwd'] === 'string' && body['cwd'] ? body['cwd'] : undefined
    const command =
      typeof body['command'] === 'string' && body['command'] ? body['command'] : undefined
    const environment = await executor({
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId,
      ...(cwd === undefined ? {} : { cwd }),
      ...(command === undefined ? {} : { command }),
      // This answer lands in a process the agent reads, so a ruled value never
      // rides it: a command that needs one is run by the app instead.
      withholdRuled: true
    })
    return { environment }
  }

  /**
   * The values one command adds over the agent session's own environment.
   *
   * Both answers come from the same executor, so the difference is exactly what
   * the command's inject rule admits and the session was never given.
   */
  private async commandAdditions(
    state: TurnState,
    input: unknown
  ): Promise<{
    added: Record<string, string>
    withheld: Record<string, string>
    cwd: string
    command: string
  } | null> {
    const executor = this.host.sessionEnvironmentExecutor
    if (!executor) return null
    const body =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    const command = typeof body['command'] === 'string' ? body['command'] : ''
    const cwd =
      typeof body['cwd'] === 'string' && body['cwd'] ? body['cwd'] : state.request.projectPath
    if (!command) return null
    const context = {
      projectId: state.request.projectId,
      threadId: state.request.threadId,
      projectPath: state.request.projectPath,
      sessionId: state.request.sessionId,
      harnessId: state.request.harnessId
    }
    // The same command resolved with and without its ruled files: the difference
    // is exactly what its rule admits and the agent's own shell never holds.
    const [withheld, admitted] = await Promise.all([
      executor({ ...context, cwd, command, withholdRuled: true }),
      executor({ ...context, cwd, command })
    ])
    return { added: addedEnvironment(admitted, withheld), withheld, cwd, command }
  }

  /**
   * Whether one command needs the app to run it, and the line to run instead.
   *
   * Never returns a value. Windows has no POSIX shell to rewrite into, so there a
   * ruled value simply never reaches an agent's shell.
   */
  private async envProbe(
    state: TurnState,
    input: unknown
  ): Promise<{ inject: boolean; command?: string }> {
    if (process.platform === 'win32') return { inject: false }
    const additions = await this.commandAdditions(state, input)
    if (!additions || Object.keys(additions.added).length === 0) return { inject: false }
    const launcher = this.host.storage.resolve(envLauncherScriptPath(state.id))
    return { inject: true, command: agentEnvRunCommand(launcher, additions.command) }
  }

  /**
   * The `cio_env_run` tool: one command run to completion, redacted.
   *
   * The directory has to stay inside the project, the way the process tool's does:
   * it decides which env file applies, and a path outside reaches none of them.
   */
  private async envRunTool(state: TurnState, input: Record<string, unknown>): Promise<unknown> {
    if (process.platform === 'win32') {
      throw new Error('Running a command with ruled env values is not supported on Windows')
    }
    const root = state.request.projectPath
    const requested = typeof input['cwd'] === 'string' && input['cwd'] ? input['cwd'] : root
    const cwd = resolve(root, requested)
    const inside = relative(root, cwd)
    if (inside.startsWith('..') || isAbsolute(inside)) {
      throw new Error('The working directory must stay inside the project')
    }
    const additions = await this.commandAdditions(state, { command: input['command'], cwd })
    if (!additions) throw new Error('No command to run')
    const seconds = typeof input['timeout_seconds'] === 'number' ? input['timeout_seconds'] : 600
    const timeoutMs = Math.min(Math.max(seconds, 1), 600) * 1000
    const base = await buildProcessEnvironmentAsync()
    const baseEnvironment: Record<string, string> = {}
    for (const [name, value] of Object.entries(base)) {
      if (typeof value === 'string') baseEnvironment[name] = value
    }
    const result = await runAgentEnvCommand(
      {
        command: additions.command,
        cwd: additions.cwd,
        baseEnvironment: { ...baseEnvironment, ...additions.withheld },
        injected: additions.added
      },
      timeoutMs
    )
    return {
      ...result,
      // Names only, so the agent can tell the rule applied without seeing a value.
      injected: Object.keys(additions.added).sort()
    }
  }

  /** Run one command with its admitted values, streaming redacted output. */
  private async envRun(state: TurnState, input: unknown, response: ServerResponse): Promise<void> {
    const additions = await this.commandAdditions(state, input)
    if (!additions) {
      this.respond(response, 400, { error: 'No command to run' })
      return
    }
    const body = input as Record<string, unknown>
    const raw = body['env']
    const baseEnvironment: Record<string, string> = {}
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      for (const [name, value] of Object.entries(raw)) {
        if (typeof value === 'string') baseEnvironment[name] = value
      }
    }
    streamAgentEnvRun(
      {
        command: additions.command,
        cwd: additions.cwd,
        baseEnvironment,
        injected: additions.added
      },
      response
    )
  }

  async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const authorization = request.headers.authorization
      const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : ''
      const turnId = this.host.turnIdsByToken.get(token)
      const state = turnId ? this.host.turns.get(turnId)?.state : undefined
      if (request.method !== 'POST' || !state || !turnId || !request.url) {
        this.respond(response, 404, { error: 'Not found' })
        return
      }
      const input = await readJsonBody(request)
      if (request.url === SESSION_ENVIRONMENT_ROUTE) {
        // Only Pi applies values to its own process through this route. Every
        // other harness's agent can read the turn token, so the route answering
        // it would hand a ruled value to the agent in plain text.
        if (state.request.harnessId !== 'pi') {
          this.respond(response, 404, { error: 'Not found' })
          return
        }
        this.respond(response, 200, await this.sessionEnvironment(state, input))
        return
      }
      if (request.url === ENV_PROBE_ROUTE) {
        this.respond(response, 200, await this.envProbe(state, input))
        return
      }
      if (request.url === ENV_RUN_ROUTE) {
        await this.envRun(state, input, response)
        return
      }
      const handler = this.host.bridgeHandlers.get(request.url)
      if (!handler) {
        this.respond(response, 404, { error: 'Not found' })
        return
      }
      const prepared = await this.callRouteForTurn(turnId, request.url, input)
      this.respond(response, 200, prepared)
    } catch (error) {
      this.respond(response, 400, {
        error: error instanceof Error ? error.message : 'Utility gateway request failed'
      })
    }
  }

  /**
   * Run one granted route for one turn, wherever the call arrived from.
   *
   * The app's own loopback listener and an Oven's utility host both reach the
   * same turn state, so a route has exactly one implementation and its callers
   * only own how the bytes arrived: an HTTP request here, or a frame over the
   * Oven relay (see `handleRequest` above and the app-side relay client). The
   * grant is re-checked here because an Oven host holds the turn's token and
   * must not be able to widen it.
   */
  async callRouteForTurn(turnId: string, route: string, input: unknown): Promise<unknown> {
    const state = this.host.turns.get(turnId)?.state
    if (!state) throw new Error('This turn is no longer active')
    if (route === SESSION_ENVIRONMENT_ROUTE) {
      if (state.request.harnessId !== 'pi') throw new Error(`The gateway has no route ${route}`)
      return this.sessionEnvironment(state, input)
    }
    const handler = this.host.bridgeHandlers.get(route)
    if (!handler) throw new Error(`The gateway has no route ${route}`)
    const direct = GATEWAY_TOOLS.find((tool) => tool.route === route)
    if (!direct || !state.grantedTools.some((tool) => tool.name === direct.name))
      throw new Error('Tool is not granted to this turn')
    const body =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    // The pager fields belong to the gateway, never to the tool: they are read
    // here and stripped, so a utility never receives an argument its schema does
    // not declare.
    const { request: page, rest } = readPageRequest(body)
    if (page.pageRef !== null) {
      const held = this.pagedText.read(state.request.threadId, page.pageRef)
      if (!held)
        throw new Error(
          'That page reference is not held any more, or belongs to another thread. Call the tool again for a new first page.'
        )
      // A later page is a read, never a second dispatch: a preview, a checkpoint
      // or any other mutation must not run again because its answer was long.
      return heldPageResult(held, page)
    }
    const result = await handler(state, rest)
    // A tool that declares an output schema is answered with the payload both
    // ways: content parts for a model, the same data for a script. Every other
    // route keeps the exact body it has always returned.
    const shaped = this.host.structuredRoutes.has(route) ? gatewayStructuredResult(result) : result
    const presented = pageOversizedResult(
      shaped,
      state.request.threadId,
      direct.name,
      page,
      this.pagedText
    )
    let measurement: GatewayOutputMeasurement | undefined
    const prepared = await budgetGatewayOutput(presented, state.request.projectPath, {
      limit: page.charSize,
      observe: (value) => {
        measurement = value
      }
    })
    if (measurement) {
      await this.audit(state, 'gateway.output_budgeted', {
        ...measurement,
        route,
        stage: 'gateway_text_preview',
        nativeModelInputCharacters: null
      }).catch((error: unknown) => {
        Logger.error('Could not record gateway output measurement:', error)
      })
    }
    return prepared
  }

  /**
   * Re-read the registry for the current turn so a utility installed or removed
   * while the turn is running is visible to the very next gateway call instead of
   * only after a reload. Rate-limited because a chatty agent may search several
   * times per second, and forced right after this turn installs something.
   */
  async refreshEligible(state: TurnState, options: { force?: boolean } = {}): Promise<void> {
    const now = Date.now()
    if (
      options.force !== true &&
      now - state.eligibilityRefreshedAt < ELIGIBILITY_REFRESH_INTERVAL_MS
    ) {
      return
    }
    state.eligibilityRefreshedAt = now
    const next = new Map(
      (await this.resolveEligibleUtilities(state.request)).map((entry) => [entry.utility.id, entry])
    )
    // The Cua Driver entry came from inspecting the installed binary, so keep that
    // resolution rather than paying installation discovery again.
    const cuaUtility = state.eligible.get(CUA_UTILITY_ID)
    if (cuaUtility && !next.has(CUA_UTILITY_ID)) next.set(CUA_UTILITY_ID, cuaUtility)
    state.eligible = next
    // An activated utility keeps the definition it was activated with, so an
    // edit made while the turn runs (re-pointed URL, another header) has to be
    // carried into that entry too: invocation reads it before the eligible map,
    // and a stale copy there would keep the old settings in force until the turn
    // ended. Dropping the client is `ensureMcpClient`'s job, which compares the
    // settings each connection was opened with.
    for (const utilityId of state.activated.keys()) {
      const fresh = next.get(utilityId)
      if (fresh) state.activated.set(utilityId, fresh)
    }
    // A refresh lists only what is eligible now, so an activated utility missing
    // from it was disabled, deleted, or moved out of scope while this turn ran.
    // Dropping it here is what lands that change mid-turn: the call the transcript
    // already made has returned, and keeping the id alive on its behalf was what
    // made a disabled capability stay callable until the user sent another message.
    await this.forgetUtilities(state, reconcileActivated(state, new Set(next.keys())))
  }

  /**
   * Why a utility an agent asked for is unreachable, when the registry can say.
   *
   * A user who switches a capability off expects it to stop being callable, and
   * an agent should report that as the user's change rather than as a broken app,
   * so the registry is consulted once on the failure path only.
   */
  async unreachableUtilityReason(utilityId: string): Promise<string | null> {
    const utility = await this.host.registry.get(utilityId)
    if (!utility) return `\`${utilityId}\` is no longer installed.`
    if (!utility.enabled) {
      return `\`${utilityId}\` was switched off in Utilities, so it is unavailable for the rest of this session.`
    }
    return null
  }

  /**
   * Land a registry change in every turn that is already running.
   *
   * The read inside `refreshEligible` covers the next search or activation, but
   * not a utility a turn already activated. Without this, switching a capability
   * off would leave it callable until the turn ended, which reads as the change
   * needing a restart. Dropping it from live turn state means the very next
   * invoke reports it as unavailable.
   */
  async applyRegistryChange(utilityId: string): Promise<void> {
    for (const turn of this.host.turns.values()) {
      const state = turn.state
      const wasReachable = forgetUtility(state, utilityId)
      await this.forgetUtilities(state, [utilityId])
      // The next search must re-read the registry instead of serving the set this
      // turn built before the change.
      state.eligibilityRefreshedAt = 0
      // Re-read it now rather than waiting for a search. A capability that was
      // only edited (a re-pointed URL, another header) is still eligible, and
      // leaving it forgotten until the agent searched again made the edit read
      // as the utility having disappeared mid-turn. A disabled or deleted one
      // stays out of the fresh list, so this cannot resurrect it.
      await this.refreshEligible(state, { force: true }).catch((error: unknown) =>
        Logger.dev('Eligible utilities could not be re-read after a registry change:', error)
      )
      if (wasReachable) await this.audit(state, 'utility.registry_changed', { utilityId })
    }
  }

  /** Forget utilities a turn may no longer reach, releasing what belonged to them. */
  async forgetUtilities(state: TurnState, utilityIds: readonly string[]): Promise<void> {
    await Promise.all(utilityIds.map((utilityId) => this.releaseUtility(state, utilityId)))
  }

  /** End one utility's CUA session and close its MCP client, if it had either. */
  async releaseUtility(state: TurnState, utilityId: string): Promise<void> {
    const sessionId = state.cuaSessionIds.get(utilityId)
    const client = state.clients.get(utilityId)
    state.cuaSessionIds.delete(utilityId)
    state.clients.delete(utilityId)
    state.clientSignatures.delete(utilityId)
    if (!client) return
    if (sessionId) {
      await client.callTool('end_session', { session: sessionId }).catch(() => undefined)
    }
    await Promise.allSettled([client.close()])
  }

  /**
   * Tell the app that this turn entered an authored-work session.
   *
   * Only the app-owned authored-work capabilities count as entering one: picking
   * up any other utility is neither a design nor a composition. Reported on the
   * real activation and not on the already-active no-op, because the first
   * activation is the moment the agent entered the session. Best-effort, because
   * the record is how the user watches the work rather than the work itself, and
   * a failed write must never fail the activation that was asked for.
   *
   * A video is the one exception, because picking the capability up is not the
   * same act for it. A design capability is only ever used to make a design, so
   * activating it is entering that session. The video capability also makes every
   * throwaway clip a conversation is handed, and that work is delivered inline as
   * an artifact rather than edited: an activation recorded as a session would dock
   * a video editor over a film nobody is going to open, and keep it there for the
   * rest of the thread's life. The session is therefore recorded by the work
   * itself, on the first preview of a composition that lives where compositions
   * live (see `recordPreview`), which is the same fact for a thread the agent
   * started and one the user opened with the tag.
   */
  noteAuthoredWorkSession(state: TurnState, utilityId: string): void {
    if (utilityId !== APP_DESIGN_UTILITY_ID) return
    try {
      this.host.authoredWorkSessionRecorder?.({
        projectId: state.request.projectId,
        threadId: state.request.threadId,
        kind: 'design'
      })
    } catch (error) {
      Logger.error('Authored-work session record failed:', error)
    }
  }

  /**
   * The design capability's playbook, with the external-asset paragraph rebuilt
   * from the current settings policy.
   *
   * Resolved rather than seeded because both facts are user settings: the CDN
   * allowlist decides which hosts will actually load, and the work roots say
   * where a design or a composition is written. All paths that hand the playbook
   * to a model   activation, the promotion a `@cio-design` session performs at
   * turn start, and a post-compaction docs re-dump   come through here, so they
   * cannot disagree.
   */
  async workContext(
    threadId: string
  ): Promise<{ roots: ReturnType<typeof currentWorkRoots>; note: string }> {
    if (!this.host.database) return { roots: currentWorkRoots(), note: '' }
    const thread = await new ThreadRepo(this.host.database).getViaWorker(threadId)
    const current = await new DesignRepo(this.host.database).forThreadViaWorker(threadId)
    return {
      roots: currentWorkRoots(thread?.projectId),
      note: current
        ? `\nThe current ${current.kind} is in ${JSON.stringify(current.directory)}. Continue editing this folder. An individual save-path change affects only this folder. The project save root controls new work. Use the current recorded path rather than paths in older messages.\n`
        : ''
    }
  }

  /** Build the capability payload (tools, operations, or instructions) that
   *  activation and cio_util_docs_lookup hand back to the model. Shared so a
   *  post-compaction docs re-dump is byte-identical to the original listing. */
  /**
   * The session briefing to hand back with an activation, when that activation is
   * what opens the session.
   *
   * A turn the user tagged carries its contract in the prompt, which was composed
   * before the agent read anything. A turn where the agent reaches for the
   * capability itself has no such prompt, so the briefing travels with the
   * activation and the session opens the same way, naming the folder the project is
   * pointed at right now. That folder is read live rather than left to the playbook,
   * because by the time an agent activates the capability it may already have written
   * files somewhere else, and the briefing is the one place it is certain to read
   * before it writes more. Empty when the turn already carries the session, because
   * the prompt is then the copy in hand and a second one would say the same thing
   * twice.
   */
  async sessionOpeningFor(state: TurnState, utilityId: string): Promise<string> {
    if (utilityId === APP_DESIGN_UTILITY_ID) {
      const session = state.request.designSession
      return session === undefined || session === 'off'
        ? designSessionBriefing(
            'activation',
            currentWorkRoot('design', state.request.projectId),
            this.host.database === undefined
              ? ''
              : await designGroupBriefing(this.host.database, state.request.projectId)
          )
        : ''
    }
    if (utilityId === APP_VIDEO_UTILITY_ID) {
      const session = state.request.videoSession
      return session === undefined || session === 'off'
        ? videoSessionBriefing('activation', currentWorkRoot('video', state.request.projectId))
        : ''
    }
    return ''
  }

  isComputerUseUtility(resolved: ResolvedUtility): boolean {
    if (resolved.utility.id === CUA_UTILITY_ID) return true
    const capability = normalizeCapability(resolved.binding.nativeCapability ?? '')
    return capability === 'computer_use'
  }

  /**
   * Forget a connection that cannot answer any more, so the next call reconnects.
   *
   * Two failures land here. The Cua daemon can die under a live run (a crash, a
   * driver update, another run restarting it in its own mode), and the `cua-driver
   * mcp` server owns one connection to it and never re-establishes it: the
   * connected server keeps answering `daemon transport error ... cua-driver.sock:
   * No such file or directory` while a freshly spawned one starts a new daemon and
   * works. Any other MCP server can simply stop answering, which the client reports
   * as a request that ran out of budget and a connection it retired on the way out.
   *
   * Closing the client and forgetting its session is what lets the next call
   * reconnect: reconnecting re-claims the daemon, which starts a fresh one on
   * macOS, and the cursor session is re-created on it. The session id is dropped
   * with the client because that session lived inside the daemon that just died.
   *
   * The call that failed is deliberately never retried: a computer-use operation
   * may already have moved the mouse or typed, so replaying it is not safe.
   *
   * The failing client is the one named here, and it is only forgotten when it is
   * still the cached one: the gateway serves concurrent requests, so another call
   * may already have replaced it with a fresh connection that must survive.
   */
  async dropUnusableTransport(
    state: TurnState,
    resolved: ResolvedUtility,
    client: McpClient,
    error: unknown
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error)
    const daemonLost = this.isComputerUseUtility(resolved) && isCuaDaemonTransportFailure(message)
    if (client.usable && !daemonLost) return
    const utilityId = resolved.utility.id
    if (state.clients.get(utilityId) === client) {
      state.clients.delete(utilityId)
      state.clientSignatures.delete(utilityId)
      if (this.isComputerUseUtility(resolved)) state.cuaSessionIds.delete(utilityId)
    }
    await client.close().catch(() => undefined)
    Logger.dev('MCP connection retired; the next call reconnects', { utilityId, daemonLost })
  }

  /**
   * Where this run's Cua cursor sits right now, in screen points, or null when
   * the driver has reported no position yet or the read failed.
   *
   * The read is decoration for the PiP monitor and never changes the run's state,
   * so a failure is a dev-level detail and the next operation reports again: the
   * operation that just ran already changed whatever the run meant to change.
   */
  async readAgentCursor(
    state: TurnState,
    utilityId: string,
    client: McpClient
  ): Promise<{ x: number; y: number } | null> {
    const sessionId = state.cuaSessionIds.get(utilityId)
    if (!sessionId) return null
    try {
      return agentCursorPoint(
        await client.callTool('get_agent_cursor_state', { session: sessionId })
      )
    } catch (error) {
      Logger.dev('Cua agent cursor position could not be read:', error)
      return null
    }
  }

  /**
   * Keep every Cua operation that accepts a session label on the app-owned
   * visible session.
   *
   * Newer drivers advertise tools whose schema rejects `session` outright
   * (`apps`, `computer`, `browser`, recording controls). Attaching the label to
   * those is a schema error that executes nothing, so a tool discovered without
   * the field keeps its input exactly as the caller wrote it.
   */
  routeComputerUseInput(
    state: TurnState,
    utilityId: string,
    input: Record<string, unknown>,
    operation?: string
  ): Record<string, unknown> {
    const sessionId = state.cuaSessionIds.get(utilityId)
    if (!sessionId) return input
    if (operation) {
      const client = state.clients.get(utilityId)
      const acceptsSession = client ? this.host.sessionInputTools.get(client) : undefined
      if (acceptsSession && !acceptsSession.has(operation)) return input
    }
    return { ...input, session: sessionId }
  }

  /**
   * One fresh snapshot, the address moved onto it, and the action tried once
   * more, all under a lease on the window's snapshot slot.
   *
   * Without that lease the retry would race the rest of this app: a preview
   * frame, or another thread's gateway snapshot, arriving between the snapshot
   * and the action would take the slot with it, which is the very failure the
   * retry exists to repair.
   */
  async reanchorComputerUse(
    state: TurnState,
    resolved: ResolvedUtility,
    client: McpClient,
    utilityId: string,
    operation: string,
    input: Record<string, unknown>,
    view: CuaSnapshotView | null,
    window: { pid: number; windowId: number } | null,
    want: 'elements' | 'pixels',
    session: 'labelled' | 'implicit'
  ): Promise<{ result: unknown; snapshotId: string } | { refusal: string } | null> {
    const release = window ? await acquireCuaSnapshotLease(window.pid, window.windowId) : null
    try {
      const refreshed = await this.refreshComputerUseView(
        state,
        client,
        utilityId,
        input,
        want,
        session
      )
      if (!refreshed) return null
      const reanchored = reanchorCuaAction(operation, input, view, refreshed)
      if ('refusal' in reanchored) return { refusal: reanchored.refusal }
      const result = await this.callComputerUse(
        state,
        resolved,
        client,
        operation,
        reanchored.input
      )
      return { result, snapshotId: refreshed.snapshotId }
    } finally {
      release?.()
    }
  }

  /** One driver call, retiring a connection that cannot answer any more. */
  async callComputerUse(
    state: TurnState,
    resolved: ResolvedUtility,
    client: McpClient,
    operation: string,
    input: Record<string, unknown>
  ): Promise<unknown> {
    try {
      const target = input['target']
      const desktop =
        input['scope'] === 'desktop' ||
        (typeof target === 'object' &&
          target !== null &&
          (target as Record<string, unknown>)['kind'] === 'desktop')
      const background =
        this.host.backgroundInputTools.get(client)?.has(operation) &&
        input['delivery_mode'] === undefined &&
        !desktop
      // Preserve explicit foreground requests and desktop-only operations. Never
      // replay uncertain or partial input: the agent must observe those first.
      const routed = background ? { ...input, delivery_mode: 'background' } : input
      const result = await client.callTool(operation, routed)
      if (background && cuaRefusal(result)?.code === 'background_unavailable') {
        return await client.callTool(operation, { ...input, delivery_mode: 'foreground' })
      }
      return result
    } catch (error) {
      await this.dropUnusableTransport(state, resolved, client, error)
      throw error
    }
  }

  /**
   * A snapshot the model asked for, taken under the window's lease.
   *
   * Another turn's gateway holds the same window while it re-anchors an action
   * it is about to perform, and this call would take that snapshot's place. The
   * lease is milliseconds long in practice, so waiting for it costs a snapshot
   * nothing and is the difference between the other turn's action landing and it
   * being refused.
   */
  async snapshotUnderLease(
    state: TurnState,
    resolved: ResolvedUtility,
    client: McpClient,
    operation: string,
    input: Record<string, unknown>,
    window: { pid: number; windowId: number } | null
  ): Promise<unknown> {
    const release = window ? await acquireCuaSnapshotLease(window.pid, window.windowId) : null
    try {
      return await this.callComputerUse(state, resolved, client, operation, input)
    } finally {
      release?.()
    }
  }

  /**
   * One snapshot of the window an action addresses, taken for the gateway's own
   * re-anchoring. An element address needs the tree and nothing else, and the
   * driver returns the handles with it; a pixel address needs the screenshot and
   * no accessibility walk at all. The walk gets a 5 second budget because
   * re-anchoring a large app's element against a tree that was truncated on
   * arrival would refuse an action the driver could otherwise have performed.
   */
  async refreshComputerUseView(
    state: TurnState,
    client: McpClient,
    utilityId: string,
    input: Record<string, unknown>,
    want: 'elements' | 'pixels',
    session: 'labelled' | 'implicit'
  ): Promise<CuaSnapshotView | null> {
    const pid = typeof input['pid'] === 'number' ? input['pid'] : null
    const windowId = typeof input['window_id'] === 'number' ? input['window_id'] : null
    if (pid === null || windowId === null) return null
    const request = {
      pid,
      window_id: windowId,
      include_screenshot: want === 'pixels',
      include_accessibility_tree: want === 'elements',
      ...(want === 'elements' ? { timeout_ms: 5000 } : {})
    }
    const routed =
      session === 'labelled'
        ? this.routeComputerUseInput(state, utilityId, request, 'get_window_state')
        : request
    const result = await client.callTool('get_window_state', routed).catch((error: unknown) => {
      Logger.dev('Cua snapshot refresh failed:', error)
      return null
    })
    return cuaSnapshotView(result)
  }

  async credentialEnvironment(utility: UtilityDefinition): Promise<Record<string, string>> {
    return resolveCredentialEnvironment(utility.credentials, (secretRef) =>
      this.host.vault.resolve(secretRef)
    )
  }

  async audit(state: TurnState, action: string, details: Record<string, unknown>): Promise<void> {
    await this.host.storage.appendRaw(
      dailyLogRelativePath(UTILITY_EVENTS_LOG_FILE),
      `${JSON.stringify({
        timestamp: Date.now(),
        action,
        turnId: state.id,
        harnessId: state.request.harnessId,
        projectId: state.request.projectId,
        threadId: state.request.threadId,
        ...details
      })}\n`
    )
  }

  respond(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(body))
  }
}
