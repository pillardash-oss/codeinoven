import { buildProcessEnvironmentAsync } from '../cli-environment'
import { AcpClient } from './acp-client'
import { acpModelConfigOption } from './acp-catalog'
import type { AcpAgent } from '../../../lib/acp'
import { Logger } from '../../system/logger'
import { join } from 'node:path'
import { AcpError } from './acp-client'
import {
  acpArray,
  acpRecord,
  acpString,
  type AcpAgentCapabilities,
  type AcpContentBlock,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpNewSessionResult
} from './acp-protocol'

/** ACP revision this client speaks. Agents answer with their own; a mismatch is reported. */
export const ACP_PROTOCOL_VERSION = 1

export interface AcpTransportHandlers {
  /** The configured agent, read at spawn time so an edit applies to the next turn. */
  resolveConfig: () => Promise<AcpAgent | null>
  /** One agent notification (`session/update` and friends). */
  notification: (method: string, params: unknown) => void
  /** One agent request (`session/request_permission`, `fs/*`, `terminal/*`). */
  request: (method: string, params: unknown) => Promise<unknown>
  /** The agent process ended. */
  exit: (info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean }) => void
  /**
   * The agent process started, so the app can register it as a harness root.
   *
   * Every other harness registers the process it spawns with the agent process
   * service; an unregistered one is invisible to the task manager and cannot be
   * stopped from it, and because its parent is the app's own main process the
   * orphan adoption pass skips it too.
   */
  spawned: (info: { pid: number | undefined; command: string; cwd: string }) => void
  /** CodeInOven's own version, reported as `clientInfo.version`. */
  clientVersion?: string
}

/** Fallback client version when the caller passes none (tests, early boot). */
const FALLBACK_CLIENT_VERSION = '0.0.0'

/**
 * One ACP agent process for one project.
 *
 * The agent is a long-lived JSON-RPC peer that hosts many sessions, so the
 * process is shared by every thread in the project and only torn down on
 * dispose, restart or a dead process. `initialize` runs once per process.
 */
export class AcpTransport {
  private client: AcpClient | null = null
  private starting: Promise<AcpInitializeResult> | null = null
  private capabilities: AcpAgentCapabilities | null = null
  /** Session id to the config option id that selects its model, when reported. */
  private readonly modelConfigIds = new Map<string, string>()
  /** Agent-run auth methods from `initialize`, used when a session needs auth. */
  private authMethodIds: string[] = []

  constructor(
    readonly projectPath: string,
    private readonly handlers: AcpTransportHandlers
  ) {}

  get pid(): number | undefined {
    return this.client?.pid
  }

  get diagnostics(): string {
    return this.client?.diagnostics ?? ''
  }

  get agentCapabilities(): AcpAgentCapabilities | null {
    return this.capabilities
  }

  /** Spawn and handshake, or reuse the running agent. */
  async initialize(): Promise<AcpInitializeResult> {
    if (this.starting) return this.starting
    this.starting = this.handshake()
    try {
      return await this.starting
    } catch (error) {
      this.starting = null
      throw error
    }
  }

  /** Open a session in the project directory and report what the agent exposes. */
  async newSession(mcpServers: readonly AcpMcpServer[] = []): Promise<AcpNewSessionResult> {
    await this.initialize()
    const rawResult = await this.withAuth(() =>
      this.requireClient().request('session/new', {
        cwd: this.projectPath,
        mcpServers: this.supportedMcpServers(mcpServers)
      })
    )
    const result = acpRecord(rawResult)
    const sessionId = acpString(result?.['sessionId'])
    if (!sessionId) throw new Error('The ACP agent did not return a session id')
    Logger.info('ACP newSession raw result', {
      projectPath: this.projectPath,
      sessionId,
      resultKeys: result ? Object.keys(result) : [],
      hasModels: !!result?.models,
      hasModes: !!result?.modes
    })
    const configOptions = Array.isArray(result?.['configOptions'])
      ? (result?.['configOptions'] as AcpNewSessionResult['configOptions'])
      : undefined
    const modelConfig = acpModelConfigOption({ configOptions })
    if (modelConfig) this.modelConfigIds.set(sessionId, modelConfig.id)
    return {
      sessionId,
      ...(acpRecord(result?.['models'])
        ? { models: result?.['models'] as AcpNewSessionResult['models'] }
        : {}),
      ...(acpRecord(result?.['modes'])
        ? { modes: result?.['modes'] as AcpNewSessionResult['modes'] }
        : {}),
      ...(Array.isArray(result?.['configOptions'])
        ? { configOptions: result?.['configOptions'] as AcpNewSessionResult['configOptions'] }
        : {})
    }
  }

  /** Run one prompt. Resolves when the agent finishes the turn. */
  async prompt(
    sessionId: string,
    blocks: readonly AcpContentBlock[],
    timeoutMs: number
  ): Promise<unknown> {
    return this.requireClient().request('session/prompt', { sessionId, prompt: blocks }, timeoutMs)
  }

  /** Ask the agent to stop the running turn. ACP defines this as a notification. */
  cancel(sessionId: string): void {
    this.client?.notify('session/cancel', { sessionId })
  }

  /** Select the model a turn runs on. Unsupported agents ignore it. */
  async setModel(sessionId: string, modelId: string): Promise<void> {
    const configId = this.modelConfigIds.get(sessionId)
    if (configId) {
      await this.requireClient().request(
        'session/set_config_option',
        { sessionId, configId, value: modelId },
        30_000
      )
      return
    }
    try {
      await this.requireClient().request('session/set_model', { sessionId, modelId }, 30_000)
    } catch (error) {
      // A reloaded session never reported its config options here; agents that
      // only implement the config option API still accept the standard "model" id.
      await this.requireClient()
        .request(
          'session/set_config_option',
          { sessionId, configId: 'model', value: modelId },
          30_000
        )
        .catch(() => {
          throw error
        })
    }
  }

  /**
   * Resume a session the agent still holds, replaying its history as updates.
   * The spec requires `cwd` and `mcpServers` here exactly as on `session/new`;
   * agents that validate params (Kilo, OpenCode) refuse a bare session id.
   */
  async loadSession(sessionId: string, mcpServers: readonly AcpMcpServer[] = []): Promise<void> {
    // `session/resume` reattaches without replaying history; prefer it when the
    // agent offers it, since the transcript already holds that history.
    const method = this.capabilities?.sessionCapabilities.resume ? 'session/resume' : 'session/load'
    const result = acpRecord(
      await this.withAuth(() =>
        this.requireClient().request(
          method,
          { sessionId, cwd: this.projectPath, mcpServers: this.supportedMcpServers(mcpServers) },
          120_000
        )
      )
    )
    const configOptions = Array.isArray(result?.['configOptions'])
      ? (result?.['configOptions'] as AcpNewSessionResult['configOptions'])
      : undefined
    const modelConfig = acpModelConfigOption({ configOptions })
    if (modelConfig) this.modelConfigIds.set(sessionId, modelConfig.id)
  }

  /**
   * Close a session the agent no longer needs. Used for the disposable session
   * a catalog probe opens, so refreshing models does not leak conversations.
   */
  async closeSession(sessionId: string): Promise<void> {
    this.modelConfigIds.delete(sessionId)
    if (!this.capabilities?.sessionCapabilities.close) return
    try {
      await this.requireClient().request('session/close', { sessionId }, 30_000)
    } catch (error) {
      // Close is idempotent: an already-gone session (-32002) is a success.
      if (error instanceof AcpError && error.code === -32002) return
      throw error
    }
  }

  /**
   * Remote MCP servers only go to an agent that advertised that transport;
   * stdio is mandatory for every agent. Headers are required by the schema.
   */
  private supportedMcpServers(servers: readonly AcpMcpServer[]): AcpMcpServer[] {
    const mcp = this.capabilities?.mcpCapabilities
    return servers.flatMap((server): AcpMcpServer[] => {
      if (!('type' in server))
        return [{ ...server, args: server.args ?? [], env: server.env ?? [] }]
      if (server.type === 'http' && !mcp?.http) return []
      if (server.type === 'sse' && !mcp?.sse) return []
      return [{ ...server, headers: server.headers ?? [] }]
    })
  }

  /**
   * Run a session request, authenticating once when the agent answers
   * `auth_required` (-32000) and offers exactly one agent-run method.
   */
  private async withAuth<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      const methodId = this.authMethodIds.length === 1 ? this.authMethodIds[0] : undefined
      if (!(error instanceof AcpError) || error.code !== -32000 || !methodId) throw error
      await this.requireClient().request('authenticate', { methodId }, 120_000)
      return run()
    }
  }

  /** Stop the agent process; the next turn spawns a fresh one. */
  stop(): void {
    this.client?.stop()
    this.client = null
    this.starting = null
    this.capabilities = null
  }

  private requireClient(): AcpClient {
    const client = this.client
    if (!client?.alive) throw new Error('The ACP agent is not running')
    return client
  }

  private async handshake(): Promise<AcpInitializeResult> {
    const config = await this.handlers.resolveConfig()
    if (!config) {
      throw new Error('This ACP agent is no longer configured. Add it again in Harnesses.')
    }
    const client = new AcpClient({
      command: config.command,
      args: config.args,
      cwd: this.projectPath,
      env: await this.spawnEnvironment(config),
      onNotification: (method, params) => this.handlers.notification(method, params),
      onRequest: (method, params) => this.handlers.request(method, params),
      onExit: (info) => {
        this.client = null
        this.starting = null
        this.capabilities = null
        this.handlers.exit(info)
      }
    })
    this.client = client
    client.start()
    this.handlers.spawned({
      pid: client.pid,
      command: acpAgentCommandLine(config),
      cwd: this.projectPath
    })
    const result = acpRecord(
      await client.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          auth: { terminal: false }
        },
        clientInfo: {
          name: 'CodeInOven',
          title: 'CodeInOven',
          // Some agents (cline 3.0.61 among them) reject the handshake when the
          // client reports no version, so this is always present.
          version: this.handlers.clientVersion ?? FALLBACK_CLIENT_VERSION
        }
      })
    )
    this.capabilities = acpCapabilities(result?.['agentCapabilities'])
    // Terminal auth methods are only offered to clients that set auth.terminal,
    // and must never be passed to `authenticate`; keep the agent-run ones.
    this.authMethodIds = acpArray(result?.['authMethods']).flatMap((entry) => {
      const method = acpRecord(entry)
      const id = acpString(method?.['id'])
      const type = acpString(method?.['type']) ?? 'agent'
      return id && type === 'agent' ? [id] : []
    })
    return {
      protocolVersion:
        typeof result?.['protocolVersion'] === 'number'
          ? (result['protocolVersion'] as number)
          : ACP_PROTOCOL_VERSION,
      agentCapabilities: this.capabilities,
      ...(acpRecord(result?.['agentInfo'])
        ? { agentInfo: result?.['agentInfo'] as AcpInitializeResult['agentInfo'] }
        : {})
    }
  }

  private async spawnEnvironment(config: AcpAgent): Promise<NodeJS.ProcessEnv> {
    const env = await buildProcessEnvironmentAsync()
    for (const [key, value] of Object.entries(config.env)) env[key] = value
    // Pass KILO_CONFIG so Kilo CLI ACP server finds the user's config
    if (!env.KILO_CONFIG) {
      const os = await import('node:os')
      const fs = await import('node:fs/promises')
      const homedir = os.homedir()
      const configPath = join(homedir, '.config', 'kilo', 'kilo.json')
      const configPathC = join(homedir, '.config', 'kilo', 'kilo.jsonc')
      if (
        await fs
          .access(configPath)
          .then(() => true)
          .catch(() => false)
      ) {
        env.KILO_CONFIG = configPath
      } else if (
        await fs
          .access(configPathC)
          .then(() => true)
          .catch(() => false)
      ) {
        env.KILO_CONFIG = configPathC
      }
    }
    return env
  }
}

/**
 * The command line a task-manager row names an agent by, the way a native
 * harness reports `${command} serve`.
 */
export function acpAgentCommandLine(agent: Pick<AcpAgent, 'command' | 'args'>): string {
  return [agent.command, ...agent.args].filter(Boolean).join(' ')
}

/** Read agent capabilities defensively: an older agent may report only a subset. */
function acpCapabilities(value: unknown): AcpAgentCapabilities {
  const record = acpRecord(value) ?? {}
  const prompt = acpRecord(record['promptCapabilities']) ?? {}
  const mcp = acpRecord(record['mcpCapabilities']) ?? {}
  const session = acpRecord(record['sessionCapabilities']) ?? {}
  // A session capability is advertised as an object (possibly empty), never a boolean.
  const advertised = (value: unknown): boolean => value === true || acpRecord(value) !== null
  return {
    loadSession: record['loadSession'] === true,
    mcpCapabilities: { http: mcp['http'] === true, sse: mcp['sse'] === true },
    sessionCapabilities: {
      close: advertised(session['close']),
      resume: advertised(session['resume'])
    },
    promptCapabilities: {
      image: prompt['image'] === true,
      audio: prompt['audio'] === true,
      embeddedContext: prompt['embeddedContext'] === true
    }
  }
}
