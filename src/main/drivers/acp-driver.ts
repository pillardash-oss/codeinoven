import type {
  AgentMessage,
  AgentPart,
  AgentQuestionRequest,
  HarnessCommand,
  PermissionReply,
  ProviderCatalog,
  ThreadSettings
} from '../../lib/types'
import { APP_NAME } from '../../lib/brand'
import type {
  CliLineParseContext,
  CliLineParseResult,
  CliTurnCommand,
  PersistentCliSession
} from './persistent-cli-driver'
import { PersistentCliDriver } from './persistent-cli-driver'
import { cliProjectPathHash } from './persistent-cli/persistent-cli-session'
import {
  PermissionRequestGoneError,
  QuestionRequestGoneError,
  type CheapModelRequest,
  type CheapModelResult,
  type GenerateTitleOptions,
  type HarnessCapabilities,
  type HarnessDriver,
  type SendHeartbeatPingOptions,
  type SendPromptOptions,
  type SteerPromptOptions
} from './driver.interface'
import { Logger } from '../system/logger'
import { join } from 'node:path'
import type { StorageEngine } from '../storage/storage-engine'
import type { AcpAgent } from '../../lib/acp'
import { acpAgentStore, currentAcpAgents, type AcpAgentStore } from './acp/acp-agents-store'
import { AcpTransport } from './acp/acp-transport'
import { acpProviderCatalog } from './acp/acp-catalog'
import { buildTitlePrompt, sanitizeGeneratedTitle } from '../chat/title-generator'
import { AcpTurnFold } from './acp/acp-session'
import { NO_PROMPT_CAPABILITIES, acpPromptBlocks } from './acp/acp-content'
import { AcpPermissionRegistry } from './acp/acp-permissions'
import { utilityKey } from './claude-code/claude-commands'
import type { UtilityRuntimeOverlay, UtilityRuntimePreparationRequest } from './driver.interface'
import {
  acpRecord,
  acpSessionIdOf,
  acpString,
  type AcpMcpServer,
  type AcpPromptCapabilities,
  type AcpRequestPermissionParams,
  type AcpSessionUpdate
} from './acp/acp-protocol'

const HARNESS_NAME = 'ACP agent'
/**
 * Where a catalog probe opens its session, relative to the data root.
 *
 * Ephemeral by design, next to the other scratch working directories: the
 * probe's conversation is closed and its process stopped, so this folder must
 * never accumulate anything a project would miss.
 */
const ACP_CATALOG_PROBE_DIR = join('eph-cwd', 'acp-catalog')
/** The gateway hands its turn token to an MCP server through these variables. */
const GATEWAY_TOKEN_ENV = 'CODEINOVEN_UTILITY_BRIDGE_TOKEN'
const GATEWAY_TOKEN_FILE_ENV = 'CODEINOVEN_UTILITY_BRIDGE_TOKEN_FILE'
const TURN_TIMEOUT_MS = 60 * 60 * 1000
const AUXILIARY_TIMEOUT_MS = 90_000
/** How long an auxiliary run waits for a live turn before giving up on it. */
const AUXILIARY_TURN_WAIT_MS = 20_000

/** One CodeInOven session's binding to the ACP session that holds its context. */
interface AcpSessionBinding {
  projectPath: string
  acpSessionId: string
  modelId?: string
  commands: HarnessCommand[]
  /** What the agent said it accepts in a prompt, from `initialize`. */
  promptCapabilities: AcpPromptCapabilities
}

/**
 * The failure a prompt's stop reason describes, or null when the turn finished.
 *
 * ACP reports how a turn ended: `cancelled` means the agent abandoned the work
 * (its own transport failed, for instance), and `refusal` means it declined.
 * Both used to settle as a successful turn carrying whatever text had streamed,
 * so a truncated answer was stored as the final one and the work behind it was
 * never retried. `max_tokens` and `max_turn_requests` stop short of finishing
 * for the same reason a context limit does, and are reported so the turn is
 * resumed rather than accepted.
 */
function acpTurnOutcomeError(
  result: unknown,
  cancelledByApp: boolean
): { message: string; transient: boolean } | null {
  const stopReason = acpString(acpRecord(result)?.['stopReason'])
  if (stopReason === 'end_turn' || stopReason === undefined) return null
  if (stopReason === 'cancelled') {
    return cancelledByApp
      ? null
      : { message: 'The agent cancelled the turn before it finished', transient: true }
  }
  if (stopReason === 'refusal') {
    return { message: 'The agent refused to continue this request', transient: false }
  }
  if (stopReason === 'max_tokens') {
    return { message: 'The agent reached its token limit before finishing', transient: false }
  }
  if (stopReason === 'max_turn_requests') {
    return {
      message: 'The agent reached its request limit for this turn before finishing',
      transient: false
    }
  }
  return null
}

/**
 * One turn's prompt text: the assembled instructions, then any recap a restored
 * session needs, then the ask itself.
 */
function composeAcpTurnText(
  systemPrompt: string | undefined,
  historyRecap: string | undefined,
  text: string
): string {
  return [systemPrompt?.trim(), historyRecap?.trim(), text].filter(Boolean).join('\n\n')
}

/** The turn currently streaming on one app session. */
interface AcpActiveTurn {
  sessionId: string
  messageId: string
  fold: AcpTurnFold
  startedAt: number
  /** Prompts still open on this turn. A steer opens one, and the turn only
   *  settles when the last of them answers, so a steer never closes the turn
   *  that carried it. */
  pending: number
  /** Result of the most recently settled prompt, used for usage accounting. */
  lastResult: unknown
  /** True when this app asked the agent to stop, so a cancelled outcome is the
   *  stop the user requested rather than a turn that died on its own. */
  cancelledByApp?: boolean
}

/**
 * Generic Agent Client Protocol harness.
 *
 * Any agent binary that speaks ACP can be driven through this one adapter: the
 * user names the command, and every turn, tool call and approval then travels
 * over the protocol. Nothing here knows which product it is talking to, which is
 * what lets a harness we ship no dedicated driver for still work.
 */
export class AcpDriver extends PersistentCliDriver implements HarnessDriver {
  readonly id: string
  readonly name: string
  readonly capabilities: HarnessCapabilities = {
    // One long-lived agent process per project hosts every session in it.
    runtimeTopology: { kind: 'shared_daemon', scope: 'application' },
    streaming: true,
    // A mid-turn `session/prompt` on the live session is a steer: the agent
    // abandons its current line of work and answers the new prompt in the same
    // session, and the answer streams into the turn already on screen.
    steering: true,
    // An ACP session lives on the agent and `session/load` replays it, so a
    // binding can be restored after a restart instead of starting cold.
    nativeResume: true,
    messageHistory: 'mirrored',
    interactivePermissions: true,
    // Prompt blocks carry images (and audio where the agent accepts it); the
    // block builder degrades anything else to a reference line.
    attachments: true,
    commands: true,
    providerCatalog: true,
    sessionStatus: true,
    contextUsage: true,
    compaction: false,
    subagents: false
  }

  private readonly store: AcpAgentStore
  private readonly transports = new Map<string, AcpTransport>()
  private readonly bindings = new Map<string, AcpSessionBinding>()
  private readonly activeTurns = new Map<string, AcpActiveTurn>()
  /**
   * App sessions whose agent session is being reloaded. `session/load` replays
   * the whole conversation as `session/update` notifications before it answers;
   * those are history the transcript already holds, never part of the new turn.
   */
  private readonly replayingSessions = new Set<string>()
  private readonly permissions = new AcpPermissionRegistry(HARNESS_NAME)
  /**
   * The catalog probe running for this agent, if any.
   *
   * One probe at a time, shared by every caller that asks while it runs: two
   * concurrent discovery passes used to spawn two agent runtimes to answer the
   * same question, and the second one's process was the first one's duplicate.
   */
  private catalogProbe: Promise<ProviderCatalog[]> | null = null
  /** MCP servers this turn's utilities resolved to, handed to the agent at
   *  session creation. An ACP agent launches its own MCP servers, so the app's
   *  gateway reaches it exactly the way a user's MCP utility does. */
  private readonly mcpServers = new Map<string, AcpMcpServer[]>()
  private closed = false

  constructor(
    storage: StorageEngine,
    private agent: AcpAgent,
    private readonly clientVersion?: string
  ) {
    super(storage)
    this.id = agent.id
    this.name = agent.name
    this.store = acpAgentStore(storage)
  }

  // ---------------------------------------------------------------- transport

  private transportFor(projectPath: string): AcpTransport {
    const existing = this.transports.get(projectPath)
    if (existing) return existing
    const transport = new AcpTransport(projectPath, {
      resolveConfig: () => this.store.get(this.id),
      notification: (method, params) => this.handleNotification(method, params),
      request: (method, params) => this.handleAgentRequest(projectPath, method, params),
      exit: (info) => this.handleAgentExit(projectPath, info),
      // ACP hosts every session of a project in one agent process, so it is an
      // app-wide root: no single thread owns it and the task manager lists it
      // under the app, the same way the shared OpenCode server is listed.
      spawned: (info) => this.watchHarnessRoot(undefined, info.pid, info.command, info.cwd),
      ...(this.clientVersion ? { clientVersion: this.clientVersion } : {})
    })
    this.transports.set(projectPath, transport)
    return transport
  }

  /** One agent notification: only session updates carry app-visible content. */
  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return
    const acpSessionId = acpSessionIdOf(params)
    if (!acpSessionId) return
    const session = this.sessionForAcpId(acpSessionId)
    if (!session) return
    const update = acpRecord(acpRecord(params)?.['update'])
    if (!update) return
    const turn = this.activeTurns.get(session.id)
    const typed = update as AcpSessionUpdate
    if (typed.sessionUpdate === 'available_commands_update') {
      const binding = this.bindings.get(session.id)
      if (binding) binding.commands = [...typed.availableCommands]
      return
    }
    // Replayed history from `session/load`: folding it into the live turn
    // repeated every earlier answer inside the new one.
    if (this.replayingSessions.has(session.id)) return
    if (typed.sessionUpdate === 'usage_update') {
      this.emit({
        type: 'usage.updated',
        sessionId: session.id,
        messageId: turn?.messageId ?? `${session.id}:usage`,
        contextWindow: typed.size,
        contextUsed: typed.used
      })
      return
    }
    turn?.fold.apply(typed)
    // Remember the model the agent resolved to on this session so a later
    // auto/free turn can name it in provenance instead of falling back to 'default'.
    if (typed.sessionUpdate === 'config_option_update') {
      const binding = this.bindings.get(session.id)
      const resolved = turn?.fold.resolvedModelId
      if (typeof resolved === 'string' && resolved && binding) binding.modelId = resolved
    }
  }

  /** One agent request. Permission cards are the only thing we implement. */
  private async handleAgentRequest(
    projectPath: string,
    method: string,
    params: unknown
  ): Promise<unknown> {
    if (method === 'session/request_permission') return this.requestPermission(projectPath, params)
    // fs/* and terminal/* are advertised as unsupported, so an agent that asks
    // anyway gets a protocol-level refusal instead of silent machine access.
    throw new Error(`The ACP request "${method}" is not supported by ${APP_NAME}`)
  }

  private requestPermission(projectPath: string, params: unknown): Promise<unknown> {
    const record = acpRecord(params)
    const acpSessionId = acpString(record?.['sessionId'])
    if (!record || !acpSessionId) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    // The agent may ask on a session it created for a delegated agent, which this
    // app never bound. Cancelling there left that agent blocked on a card nobody
    // was ever shown, so the card is raised on the session whose turn is running
    // on this project. The pending entry keeps the agent's own session id for the
    // reply, and records the owning one so `session/cancel` still settles it.
    const session = this.sessionForAcpId(acpSessionId) ?? this.sessionOwingLiveTurn(projectPath)
    if (!session) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    const { request, decision } = this.permissions.open(
      record as unknown as AcpRequestPermissionParams,
      this.bindings.get(session.id)?.acpSessionId
    )
    this.emit({ type: 'permission.asked', sessionId: session.id, permission: request })
    return decision
  }

  /**
   * The app session running a turn on this project.
   *
   * An ACP agent process hosts every session in its project, so a request that
   * names an unbound session still belongs to whichever turn this app has
   * running there. That is the one a person can answer.
   */
  private sessionOwingLiveTurn(projectPath: string): PersistentCliSession | null {
    for (const [sessionId, binding] of this.bindings) {
      if (binding.projectPath !== projectPath || !this.activeTurns.has(sessionId)) continue
      return this.sessionCache.get(sessionId) ?? null
    }
    return null
  }

  private handleAgentExit(
    projectPath: string,
    info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean }
  ): void {
    this.transports.delete(projectPath)
    this.permissions.cancelAll()
    // The new agent process knows none of the old session ids, so every binding
    // for this project is stale. The app session keeps `nativeSessionId`, which
    // is what lets the next turn reload the conversation instead of starting
    // a second, empty one.
    for (const [sessionId, binding] of this.bindings) {
      if (binding.projectPath === projectPath) this.bindings.delete(sessionId)
    }
    for (const [sessionId, turn] of this.activeTurns) {
      const binding = this.bindings.get(sessionId)
      if (binding?.projectPath !== projectPath) continue
      this.abandonTurn(turn, info.expected ? null : 'The ACP agent process exited')
    }
    if (info.expected || this.closed) return
    Logger.info('ACP agent exited', { projectPath, code: info.code, signal: info.signal })
  }

  // ------------------------------------------------------------------ driver

  protected async ensureCliReady(projectPath: string): Promise<void> {
    void projectPath
    const agent = await this.store.get(this.id)
    if (!agent) throw new Error(`${this.name} is no longer configured. Add it again in Harnesses.`)
    const resolved = await this.store.statuses()
    const status = resolved.find((entry) => entry.id === this.id)
    if (status?.detail) throw new Error(status.detail)
  }

  /** ACP never spawns a per-turn CLI process; `sendPrompt` owns the transport. */
  protected buildTurnCommand(
    _projectPath: string,
    _session: PersistentCliSession,
    _options: SendPromptOptions
  ): Promise<CliTurnCommand> {
    return Promise.reject(new Error('The ACP driver does not run per-turn CLI processes'))
  }

  /** ACP speaks JSON-RPC, not JSONL turn records; content is folded in `acp-session`. */
  protected parseJsonLine(
    _value: unknown,
    _context: CliLineParseContext
  ): CliLineParseResult | null {
    return null
  }

  async listProviders(projectPath: string): Promise<ProviderCatalog[]> {
    void projectPath
    const agent = await this.store.get(this.id)
    if (!agent) {
      return [
        {
          id: this.id,
          name: this.name,
          harnessId: this.id,
          models: [],
          catalogStatus: 'unavailable',
          catalogMessage: 'This ACP agent is no longer configured.'
        }
      ]
    }
    try {
      return await this.probeCatalog(agent)
    } catch (error) {
      Logger.info('ACP listProviders error', {
        agentId: this.id,
        error: error instanceof Error ? error.message : String(error)
      })
      return [
        {
          id: this.id,
          name: agent.name,
          harnessId: this.id,
          models: [],
          catalogStatus: 'unavailable',
          catalogMessage:
            error instanceof Error ? error.message : 'The ACP agent did not report any models'
        }
      ]
    }
  }

  /**
   * Read this agent's model catalog from one throwaway session.
   *
   * The catalog describes the agent, not the project, so the probe runs in one
   * app-owned directory instead of the asking project's. Keying it by project
   * path spawned a whole agent runtime per project — four projects meant four
   * idle daemons — to answer the same list four times.
   *
   * The agent is stopped as soon as the answer is in: a probe is not a
   * conversation, and a process nothing is talking to is one the user never
   * asked for. Concurrent callers share the probe that is already running.
   */
  private probeCatalog(agent: AcpAgent): Promise<ProviderCatalog[]> {
    if (this.catalogProbe) return this.catalogProbe
    const probe = this.runCatalogProbe(agent).finally(() => {
      if (this.catalogProbe === probe) this.catalogProbe = null
    })
    this.catalogProbe = probe
    return probe
  }

  private async runCatalogProbe(agent: AcpAgent): Promise<ProviderCatalog[]> {
    const probePath = await this.catalogProbeDirectory()
    const transport = this.transportFor(probePath)
    try {
      const opened = await transport.newSession()
      Logger.info('ACP session/new result', {
        agentId: this.id,
        sessionId: opened.sessionId,
        hasModels: !!opened.models,
        hasModes: !!opened.modes,
        modelsKeys: opened.models ? Object.keys(opened.models) : [],
        availableModelsCount: Array.isArray(opened.models?.availableModels)
          ? opened.models.availableModels.length
          : 0
      })
      const catalogs = acpProviderCatalog(opened, agent.name, agent.id)
      await this.discardSession(transport, opened.sessionId)
      return catalogs
    } finally {
      // `stop` is what makes the probe a probe: the transport never outlives the
      // pass that needed it, so no agent process is left holding the app open.
      transport.stop()
      if (this.transports.get(probePath) === transport) this.transports.delete(probePath)
    }
  }

  /** The app-owned directory a catalog probe opens its session in, per agent. */
  private async catalogProbeDirectory(): Promise<string> {
    const relative = join(ACP_CATALOG_PROBE_DIR, this.id)
    await this.storage.ensureDirectory(relative)
    return this.storage.resolve(relative)
  }

  /**
   * Turn this turn's resolved utilities into ACP MCP servers.
   *
   * The app gateway is itself a stdio MCP server, so an ACP agent gets the same
   * `cio_*` tools a CLI harness gets from its launch overlay. Its token is the
   * only turn-scoped part: the agent spawns the server once per session and
   * keeps it, so the token is written where the server re-reads it each call
   * instead of being frozen into the environment of an old turn.
   */
  async prepareUtilityRuntime(
    request: UtilityRuntimePreparationRequest
  ): Promise<UtilityRuntimeOverlay> {
    const servers: AcpMcpServer[] = []
    const keys = new Set<string>()
    for (const { utility, binding } of request.resolvedUtilities) {
      if (utility.kind !== 'mcp') continue
      const baseKey = utilityKey(binding.transportName ?? utility.name)
      let name = baseKey
      for (let suffix = 2; keys.has(name); suffix += 1) name = `${baseKey}-${suffix}`
      keys.add(name)
      const config = utility.config
      if (config.transport === 'stdio') {
        const env = Object.entries(config.environment ?? {}).map(([key, value]) => ({
          name: key,
          value
        }))
        const token = config.environment?.[GATEWAY_TOKEN_ENV]
        if (token) {
          const tokenPath = await this.publishGatewayToken(request.projectPath, token)
          servers.push({
            name,
            command: config.command ?? '',
            args: [...(config.args ?? [])],
            env: [
              ...env.filter((entry) => entry.name !== GATEWAY_TOKEN_ENV),
              { name: GATEWAY_TOKEN_FILE_ENV, value: tokenPath }
            ]
          })
          continue
        }
        servers.push({
          name,
          command: config.command ?? '',
          args: [...(config.args ?? [])],
          env
        })
        continue
      }
      if (!config.url) continue
      servers.push({
        name,
        type: config.transport === 'sse' ? 'sse' : 'http',
        url: config.url,
        ...(config.headers
          ? {
              headers: Object.entries(config.headers).map(([key, value]) => ({
                name: key,
                value
              }))
            }
          : {})
      })
    }
    this.mcpServers.set(request.projectPath, servers)
    return {}
  }

  /** Write this turn's gateway token where a long-lived MCP server re-reads it. */
  private async publishGatewayToken(projectPath: string, token: string): Promise<string> {
    const relativePath = `drivers/${this.id}/gateway/${cliProjectPathHash(projectPath)}.token`
    await this.storage.writeRaw(relativePath, token)
    return this.storage.resolve(relativePath)
  }

  async sendPrompt(projectPath: string, opts: SendPromptOptions): Promise<void> {
    const session = await this.requireSession(projectPath, opts.sessionId)
    this.appendUserMessage(session, opts)
    await this.persistSession(session)

    const turnIndex = session.messages.filter((message) => message.role === 'user').length
    const turn = this.startTurn(session, `acp:${session.id}:${turnIndex}:1`)
    this.emit({ type: 'session.status', sessionId: session.id, status: { state: 'working' } })
    try {
      const transport = this.transportFor(projectPath)
      const init = await transport.initialize()
      const binding = await this.bindSession(projectPath, session, opts.settings, transport)
      // When the thread runs auto/free (modelId starts with 'default'), the agent
      // picks its own model. Remember what it resolved to so the next turn's
      // provenance names the model that actually answered instead of 'default'.
      const modelId =
        opts.settings.modelId && !opts.settings.modelId.startsWith('default')
          ? opts.settings.modelId
          : binding.modelId
      this.setTurnProvenance(
        session.id,
        opts.settings.providerId,
        modelId,
        opts.settings.thinkingLevel
      )
      const capabilities: AcpPromptCapabilities =
        init.agentCapabilities?.promptCapabilities ?? NO_PROMPT_CAPABILITIES
      // ACP has no system-prompt field and its sessions outlive this launch, so
      // the app's assembled instructions ride the turn's first text block, the
      // same way the codex and antigravity drivers deliver theirs. Without this
      // the agent never saw the project instructions, the working-scope rules or
      // the commit contract, which is why work finished without being committed.
      const blocks = await acpPromptBlocks(
        composeAcpTurnText(opts.systemPrompt, opts.historyRecap, opts.text),
        opts.attachments,
        capabilities
      )
      const result = await transport.prompt(binding.acpSessionId, blocks, TURN_TIMEOUT_MS)
      await this.settlePrompt(turn, session, result)
    } catch (error) {
      this.failTurn(turn, session, error)
    }
  }

  async abort(projectPath: string, sessionId: string): Promise<void> {
    await this.requireSession(projectPath, sessionId)
    const binding = this.bindings.get(sessionId)
    if (!binding) return
    const turn = this.activeTurns.get(sessionId)
    if (turn) turn.cancelledByApp = true
    this.transports.get(projectPath)?.cancel(binding.acpSessionId)
    // ACP: a client that cancels MUST answer its pending permission requests
    // with `cancelled`, or the agent waits on them and never ends the turn.
    this.permissions.cancelSession(binding.acpSessionId)
  }

  async replyPermission(
    projectPath: string,
    requestId: string,
    reply: PermissionReply
  ): Promise<void> {
    void projectPath
    if (!this.permissions.has(requestId)) {
      throw new PermissionRequestGoneError(undefined, requestId, HARNESS_NAME)
    }
    this.permissions.reply(requestId, reply)
  }

  async replyToQuestion(_projectPath: string, sessionId: string, requestId: string): Promise<void> {
    throw new QuestionRequestGoneError(sessionId, requestId, HARNESS_NAME)
  }

  async rejectQuestion(_projectPath: string, sessionId: string, requestId: string): Promise<void> {
    throw new QuestionRequestGoneError(sessionId, requestId, HARNESS_NAME)
  }

  async listPendingQuestions(): Promise<AgentQuestionRequest[]> {
    return []
  }

  /**
   * Send one mid-turn prompt on the live ACP session.
   *
   * ACP has no dedicated steer method, but an agent that is mid-turn accepts a
   * further `session/prompt` on the same session and answers it instead of what
   * it was doing (verified against cursor-agent: a prompt sent while it counts
   * stops the count and answers the new text). The turn stays open until every
   * prompt on it has answered, so the steer's answer lands in the message the
   * user is already reading rather than in a turn that closed underneath it.
   */
  async steerPrompt(projectPath: string, opts: SteerPromptOptions): Promise<void> {
    const session = await this.requireSession(projectPath, opts.sessionId)
    const turn = this.activeTurns.get(opts.sessionId)
    const binding = this.bindings.get(opts.sessionId)
    if (!turn || !binding) throw new Error('No ACP turn is running for this session')
    const transport = this.transportFor(binding.projectPath)
    const blocks = await acpPromptBlocks(opts.text, opts.attachments, binding.promptCapabilities)
    turn.pending += 1
    try {
      const result = await transport.prompt(binding.acpSessionId, blocks, TURN_TIMEOUT_MS)
      turn.lastResult = result
    } finally {
      await this.settlePrompt(turn, session, turn.lastResult)
    }
  }

  async listCommands(): Promise<HarnessCommand[]> {
    for (const binding of this.bindings.values()) {
      if (binding.commands.length > 0) return [...binding.commands]
    }
    return []
  }

  async runCommand(): Promise<void> {
    throw new Error('ACP agents do not expose slash commands through CodeInOven')
  }

  hasActiveTurn(sessionId: string): boolean {
    return this.activeTurns.has(sessionId)
  }

  async isSessionBusy(sessionId: string): Promise<boolean> {
    return this.activeTurns.has(sessionId)
  }

  /**
   * A cheap fingerprint of this agent's catalog inputs: the record the user
   * saved. Editing the command or parking the agent changes it, so cached
   * discovery cannot keep serving models the agent no longer offers.
   */
  async providerCatalogFingerprint(): Promise<string | null> {
    const agent = await this.store.get(this.id)
    if (!agent) return null
    return [agent.id, agent.command, agent.args.join(' '), agent.enabled ? 'on' : 'off'].join('|')
  }

  async restartRuntime(): Promise<void> {
    for (const transport of this.transports.values()) transport.stop()
    this.transports.clear()
    this.bindings.clear()
  }

  async releaseProjectResources(projectPath: string): Promise<void> {
    this.transports.get(projectPath)?.stop()
    this.transports.delete(projectPath)
    for (const [sessionId, binding] of this.bindings) {
      if (binding.projectPath === projectPath) this.bindings.delete(sessionId)
    }
  }

  prepareForProcessCleanup(): void {
    this.closed = true
  }

  dispose(): void {
    this.closed = true
    for (const transport of this.transports.values()) transport.stop()
    this.transports.clear()
    this.bindings.clear()
    this.permissions.cancelAll()
  }

  // ------------------------------------------------------------------ models

  private async bindSession(
    projectPath: string,
    session: PersistentCliSession,
    settings: ThreadSettings,
    transport: AcpTransport
  ): Promise<AcpSessionBinding> {
    let binding = this.bindings.get(session.id)
    if (!binding) {
      const resumed = await this.resumeSession(projectPath, transport, session)
      if (resumed) {
        binding = {
          projectPath,
          acpSessionId: resumed,
          commands: [],
          promptCapabilities:
            transport.agentCapabilities?.promptCapabilities ?? NO_PROMPT_CAPABILITIES
        }
      } else {
        const servers = this.mcpServers.get(projectPath) ?? []
        let opened: Awaited<ReturnType<AcpTransport['newSession']>>
        try {
          opened = await transport.newSession(servers)
        } catch (error) {
          if (servers.length === 0) throw error
          // An agent that cannot parse the server list still has to be usable, and
          // the tools are the only thing lost, never the conversation.
          Logger.dev('The ACP agent refused the app MCP servers', error)
          opened = await transport.newSession()
        }
        binding = {
          projectPath,
          acpSessionId: opened.sessionId,
          commands: [],
          promptCapabilities:
            transport.agentCapabilities?.promptCapabilities ?? NO_PROMPT_CAPABILITIES
        }
        // The app session remembers the agent's own session id, so the next
        // launch (or a reconnect after the agent process died) reloads the real
        // conversation instead of starting a second, empty one.
        if (session.nativeSessionId !== opened.sessionId) {
          session.nativeSessionId = opened.sessionId
          await this.persistSession(session).catch(() => undefined)
        }
      }
      this.bindings.set(session.id, binding)
    }
    // An agent that reports a placeholder current model (`default[]`) leaves
    // model choice to itself; naming that placeholder back to it is a request
    // it may reject, so it is only sent when it is a real model id.
    const wanted = settings.modelId
    const selectable = wanted && !wanted.startsWith('default') ? wanted : undefined
    if (selectable && selectable !== binding.modelId) {
      try {
        await transport.setModel(binding.acpSessionId, selectable)
        binding.modelId = selectable
      } catch (error) {
        Logger.dev('The ACP agent refused the selected model', error)
      }
    }
    return binding
  }

  /**
   * Reattach to the agent's own session for this app session.
   *
   * A spec-conforming contract resumes, it does not restart: the agent holds the
   * conversation and `session/load` replays it, so the thread keeps its native
   * context across an app restart or a reconnect exactly like a native harness.
   * Returns undefined when the agent cannot load sessions or no longer has this
   * one, and the caller then opens a fresh session.
   */
  private async resumeSession(
    projectPath: string,
    transport: AcpTransport,
    session: PersistentCliSession
  ): Promise<string | undefined> {
    const native = session.nativeSessionId
    const capabilities = transport.agentCapabilities
    const reattachable =
      capabilities?.loadSession === true || capabilities?.sessionCapabilities.resume === true
    if (!native || !reattachable) return undefined
    this.replayingSessions.add(session.id)
    try {
      await transport.loadSession(native, this.mcpServers.get(projectPath) ?? [])
      return native
    } catch (error) {
      Logger.dev('The ACP agent could not resume its session', error)
      session.nativeSessionId = undefined
      await this.persistSession(session).catch(() => undefined)
      return undefined
    } finally {
      this.replayingSessions.delete(session.id)
    }
  }

  /** Wait, bounded, until no turn is streaming on this project's agent process. */
  private async awaitTurnSettled(projectPath: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    const busy = (): boolean =>
      [...this.activeTurns.keys()].some((sessionId) => {
        const binding = this.bindings.get(sessionId)
        return binding === undefined || binding.projectPath === projectPath
      })
    while (busy() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  /** A probe session is not a conversation: close it when the agent allows that. */
  private async discardSession(transport: AcpTransport, sessionId: string): Promise<void> {
    await transport.closeSession(sessionId).catch(() => undefined)
  }

  // ------------------------------------------------------------------- turns

  private startTurn(session: PersistentCliSession, messageId: string): AcpActiveTurn {
    const fold = new AcpTurnFold(
      session.id,
      messageId,
      {
        partUpdated: (part) => this.publishPart(session, part),
        partDelta: (partId, field, delta) =>
          this.publishDelta(session, messageId, partId, field, delta)
      },
      this.id
    )
    const turn: AcpActiveTurn = {
      sessionId: session.id,
      messageId,
      fold,
      startedAt: Date.now(),
      pending: 1,
      lastResult: undefined
    }
    this.activeTurns.set(session.id, turn)
    return turn
  }

  private publishPart(session: PersistentCliSession, part: AgentPart): void {
    const event = { type: 'message.part.updated' as const, sessionId: session.id, part }
    this.applyEventToSession(session, event)
    this.emit(event)
  }

  private publishDelta(
    session: PersistentCliSession,
    messageId: string,
    partId: string,
    field: string,
    delta: string
  ): void {
    const event = {
      type: 'message.part.delta' as const,
      sessionId: session.id,
      messageId,
      partId,
      field,
      delta
    }
    this.applyEventToSession(session, event)
    this.emit(event)
  }

  /**
   * Record that one prompt on this turn answered, and finish the turn when it
   * was the last. A steer and the prompt it joined both land here, so whichever
   * of them answers last is what closes the message.
   */
  private async settlePrompt(
    turn: AcpActiveTurn,
    session: PersistentCliSession,
    result: unknown
  ): Promise<void> {
    turn.lastResult = result
    turn.pending = Math.max(0, turn.pending - 1)
    if (turn.pending > 0) return
    if (this.activeTurns.get(turn.sessionId) !== turn) return
    const outcome = acpTurnOutcomeError(result, turn.cancelledByApp === true)
    if (outcome) {
      // The agent stopped on its own: its transport failed or it declined. Only
      // the transport case is worth retrying on its own, so only it is marked
      // transient.
      this.failTurn(turn, session, new Error(outcome.message), outcome.transient)
      return
    }
    await this.completeTurn(turn, session, result)
  }

  private async completeTurn(
    turn: AcpActiveTurn,
    session: PersistentCliSession,
    result: unknown
  ): Promise<void> {
    this.activeTurns.delete(turn.sessionId)
    // The mirrored transcript has to hold the finished message before the turn
    // is announced as complete: this driver streams parts, and a part event
    // only folds into a message that already exists. Without this merge the
    // session kept no assistant message at all, so finalization reported "the
    // harness ended the turn without returning a final response" even though
    // the answer had streamed.
    this.mergeMessages(session, [turn.fold.message()])
    await this.persistSession(session).catch(() => undefined)
    const usage = acpRecord(acpRecord(result)?.['usage'])
    const tokens = usage ? acpTokens(usage) : undefined
    this.emit({
      type: 'message.completed',
      sessionId: turn.sessionId,
      messageId: turn.messageId,
      ...(tokens ? { tokens } : {}),
      ...(turn.fold.contextWindow ? { contextWindow: turn.fold.contextWindow } : {}),
      ...(turn.fold.usedContext ? { contextUsed: turn.fold.usedContext } : {})
    })
    this.emit({ type: 'session.idle', sessionId: turn.sessionId })
  }

  /** End a turn whose transport disappeared. `error` null means a deliberate stop. */
  private abandonTurn(turn: AcpActiveTurn, error: string | null): void {
    this.activeTurns.delete(turn.sessionId)
    if (error)
      this.emit({
        type: 'message.completed',
        sessionId: turn.sessionId,
        messageId: turn.messageId,
        error
      })
    if (error) this.emit({ type: 'session.error', sessionId: turn.sessionId, error })
    this.emit({ type: 'session.idle', sessionId: turn.sessionId })
  }

  private failTurn(
    turn: AcpActiveTurn,
    session: PersistentCliSession,
    error: unknown,
    transient = false
  ): void {
    const message = error instanceof Error ? error.message : 'The ACP turn failed'
    this.activeTurns.delete(turn.sessionId)
    // Keep whatever the turn produced, so a failed turn still explains itself.
    this.mergeMessages(session, [turn.fold.message()])
    void this.persistSession(session).catch(() => undefined)
    // A turn the agent abandoned is weather, not a verdict: the app's connection
    // wait resumes the thread on its own instead of parking it on an error card.
    const issue = transient
      ? { kind: 'network' as const, message, harnessId: this.id, retryable: true }
      : undefined
    this.emit({
      type: 'message.completed',
      sessionId: turn.sessionId,
      messageId: turn.messageId,
      error: message,
      ...(issue ? { issue } : {})
    })
    this.emit({
      type: 'session.error',
      sessionId: turn.sessionId,
      error: message,
      ...(issue ? { issue } : {})
    })
    this.emit({ type: 'session.idle', sessionId: turn.sessionId })
  }

  // -------------------------------------------------------- auxiliary runs

  async generateTitle(projectPath: string, options: GenerateTitleOptions): Promise<string | null> {
    // One shared title path for every harness: the prompt caps the message and
    // the sanitizer strips labels and quotes. Using a private prompt here meant
    // an ACP title could reach the row with a "Title:" prefix, and cutting it at
    // 120 characters stored the truncation instead of letting the row truncate.
    const answer = await this.oneShot(
      projectPath,
      buildTitlePrompt(options.message),
      options.settings
    )
    return answer ? sanitizeGeneratedTitle(answer) : null
  }

  async provideCheapModel(
    _projectPath: string,
    _request: CheapModelRequest
  ): Promise<CheapModelResult> {
    return { text: null, attempts: [] }
  }

  async sendHeartbeatPing(
    _projectPath: string,
    _options: SendHeartbeatPingOptions
  ): Promise<boolean> {
    return false
  }

  /** Run one disposable ACP session and return the text the agent produced. */
  private async oneShot(
    projectPath: string,
    prompt: string,
    settings: ThreadSettings
  ): Promise<string | null> {
    // One agent process serves every session in a project, and a second prompt
    // racing a live turn is answered unreliably: the auxiliary run waits for the
    // turn to settle (bounded) rather than starting a title job that then returns
    // nothing. A turn still running after the wait is not worth a stuck title.
    await this.awaitTurnSettled(projectPath, AUXILIARY_TURN_WAIT_MS)
    const sessionId = await this.createSession(projectPath, 'ACP one-shot')
    const transport = this.transportFor(projectPath)
    try {
      await transport.initialize()
      const opened = await transport.newSession()
      try {
        const selectable =
          settings.modelId && !settings.modelId.startsWith('default') ? settings.modelId : undefined
        if (selectable) {
          await transport.setModel(opened.sessionId, selectable).catch(() => undefined)
        }
        const fold = new AcpTurnFold(
          sessionId,
          `acp:${sessionId}:1:1`,
          {
            partUpdated: () => undefined,
            partDelta: () => undefined
          },
          this.id
        )
        this.activeTurns.set(sessionId, {
          sessionId,
          messageId: `acp:${sessionId}:1:1`,
          fold,
          startedAt: Date.now(),
          pending: 1,
          lastResult: undefined
        })
        const blocks = await acpPromptBlocks(prompt, [], NO_PROMPT_CAPABILITIES)
        await transport.prompt(opened.sessionId, blocks, AUXILIARY_TIMEOUT_MS)
        const answer = fold.answerText().trim()
        return answer.length > 0 ? answer : null
      } finally {
        this.activeTurns.delete(sessionId)
        await this.discardSession(transport, opened.sessionId)
      }
    } catch (error) {
      Logger.dev('ACP auxiliary run failed', error)
      return null
    } finally {
      this.activeTurns.delete(sessionId)
      await this.deleteSession(projectPath, sessionId).catch(() => undefined)
    }
  }

  // ------------------------------------------------------------------ lookups

  /** Resolve the app session that owns an ACP session id. */
  private sessionForAcpId(acpSessionId: string): PersistentCliSession | null {
    for (const [sessionId, binding] of this.bindings) {
      if (binding.acpSessionId !== acpSessionId) continue
      return this.sessionCache.get(sessionId) ?? null
    }
    return null
  }

  /** The model an ACP session last selected, so a caller can skip a redundant set. */
  selectedModel(sessionId: string): string | undefined {
    return this.bindings.get(sessionId)?.modelId
  }
}

function acpTokens(usage: Record<string, unknown>): AgentMessage['tokens'] {
  const count = (key: string): number =>
    typeof usage[key] === 'number' ? (usage[key] as number) : 0
  return {
    input: count('inputTokens'),
    output: count('outputTokens'),
    reasoning: count('thoughtTokens'),
    cacheRead: count('cachedReadTokens'),
    cacheWrite: count('cachedWriteTokens'),
    total: count('totalTokens')
  }
}

/** Every enabled agent, so the engine builds one driver per usable agent. */
export function configuredAcpAgents(): AcpAgent[] {
  return currentAcpAgents().filter((agent) => agent.enabled !== false)
}
