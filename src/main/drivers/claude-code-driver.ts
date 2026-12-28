import { execFile, spawn, type ChildProcess } from 'child_process'
import type {
  AgentRateLimitWindow,
  HarnessCommand,
  ProviderCatalog,
  PermissionReply,
  SessionAgentEvent,
  ThreadSettings
} from '../../lib/types'
import { fastSelectionModelId, resolveFastModelId } from '../../lib/fast-inference'
import { isReadOnlyLevel, isUnrestrictedLevel } from '../../lib/permission-level'
import type { StorageEngine } from '../storage/storage-engine'
import { BaseUrlProviderService } from '../providers/base-url-provider-service'
import { CLAUDE_CREDENTIAL_LOCK_NAME, CrossProcessMutex } from '../system/cross-process-mutex'
import { Logger } from '../system/logger'
import { SecretsService } from '../secrets/secrets-service'
import { prepareHarnessInvocation, runHarnessCommand } from './harness-runtime'
import { GATEWAY_UTILITY_ID_PREFIX } from '../../lib/utility-ids'
import {
  CLAUDE_ENV_HOOK_CONFIG_ID,
  CLAUDE_ENV_HOOK_RELATIVE_PATH,
  claudeEnvHookScript,
  claudeEnvHookSettings
} from './claude-code/claude-env-hook'
import type {
  CheapModelRequest,
  CheapModelResult,
  GenerateTitleOptions,
  HarnessAuthStatus,
  HarnessCapabilities,
  SendPromptOptions,
  SteerPromptOptions,
  UtilityRuntimeOverlay,
  UtilityRuntimePreparationRequest
} from './driver.interface'
import {
  InactiveQuestionTurnError,
  PermissionRequestGoneError,
  QuestionRequestGoneError,
  TurnInputClosedError
} from './driver.interface'
import type {
  CliLineParseContext,
  CliLineParseResult,
  CliTurnCommand,
  PersistentCliSession,
  TitleModelCandidate
} from './persistent-cli-driver'
import { PersistentCliDriver } from './persistent-cli-driver'
import {
  AUTH_CONFIRM_POLL_MS,
  AUTH_CONFIRM_TIMEOUT_MS,
  ONE_SHOT_SPAWN_LIMIT,
  OneShotSpawnGate,
  PRE_FLIGHT_AUTH_PROBE_TTL_MS,
  PRE_FLIGHT_AUTH_PROBE_TIMEOUT_MS,
  buildClaudeEnvironment,
  claudeToolName
} from './claude-code/claude-environment'
import {
  CLAUDE_COMMANDS_REQUIRING_ARGUMENTS,
  CLAUDE_NON_INTERACTIVE_COMMANDS,
  claudeEffort,
  utilityKey
} from './claude-code/claude-commands'
import {
  CLAUDE_LINGER_CLOSE_GRACE_MS,
  CLAUDE_LINGER_MAX_HOLD_MS,
  sameClaudeQuestions
} from './claude-code/claude-session-state'
import type {
  ClaudeAuthenticationReadiness,
  ClaudePermissionRequest,
  ClaudeQuestionRequest,
  ClaudeUsageProbe
} from './claude-code/claude-session-state'
import {
  THINKING_PRESETS,
  claudeAuthenticationResult,
  discoverClaudeModels,
  fallbackClaudeModel
} from './claude-code/claude-models'
import {
  CLAUDE_CONTEXT_GRACE_MS,
  CLAUDE_USAGE_REQUEST,
  CLAUDE_USAGE_TIMEOUT_MS,
  rateLimitWindows
} from './claude-code/claude-usage'
import type { ClaudeAccountUsage } from './claude-code/claude-usage'
import { claudeStreamInput } from './claude-code/claude-attachments'
import {
  claudeBackgroundedCommandId,
  claudeUserRecordText,
  latestAssistant
} from './claude-code/claude-parts'
import { claudePermissionStreamClosed } from './claude-code/claude-errors'
import { mapClaudeCodeRecord } from './claude-code/claude-stream-fold'
import { numberProperty, record, string } from './claude-code/claude-values'
import { BackgroundWorkRegistry, type BackgroundWorkEntry } from './background-work'

export { mapClaudeCodeRecord }

/** What this driver can still be woken for, after a turn's result. */
interface ClaudeBackgroundWork extends BackgroundWorkEntry {
  kind: 'sub-agent' | 'background-command'
  /** The command or agent, for a log line. */
  detail?: string
}

export class ClaudeCodeDriver extends PersistentCliDriver {
  readonly id = 'claude-code'
  readonly name = 'Claude Code'
  readonly capabilities: HarnessCapabilities = {
    runtimeTopology: { kind: 'turn_process', scope: 'session' },
    streaming: true,
    steering: true,
    nativeResume: true,
    messageHistory: 'mirrored',
    interactivePermissions: true,
    attachments: true,
    commands: true,
    providerCatalog: true,
    sessionStatus: true,
    contextUsage: true,
    compaction: true,
    subagents: true,
    structuredOutput: true,
    nativeUtilities: ['web_search', 'web_fetch']
  }
  private readonly pendingRateLimits = new Map<string, AgentRateLimitWindow[]>()
  private readonly activeUsageProbes = new Map<string, ClaudeUsageProbe>()
  private readonly authenticationReadiness = new Map<string, ClaudeAuthenticationReadiness>()
  /** Cached `claude auth status` verdict per project, so a fresh thread never
   *  re-spawns the CLI for auth on every message. */
  private readonly authProbeCache = new Map<string, { authenticated: boolean; at: number }>()
  /** Bounds concurrent one-shot claude spawns to keep the fd table stable. */
  private readonly oneShotSpawnGate = new OneShotSpawnGate(ONE_SHOT_SPAWN_LIMIT)
  /**
   * Cross-process credential-refresh mutex. Multiple app instances each hold
   * their own in-memory auth slot, so they cannot serialize each other's claude
   * spawns; this shared atomic lock closes that gap for every CodeInOven instance
   * using the same config root.
   */
  private readonly crossProcessAuthLock = new CrossProcessMutex(CLAUDE_CREDENTIAL_LOCK_NAME)
  /** Sessions whose current process has proved authentication. */
  private readonly authenticatedSessions = new Set<string>()
  private readonly pendingClaudeQuestions = new Map<string, ClaudeQuestionRequest>()
  private readonly pendingClaudePermissions = new Map<string, ClaudePermissionRequest>()
  /**
   * Scheduled input closes for a turn whose background agents went quiet, plus
   * the absolute hold ceiling for a process that keeps emitting output without
   * doing anything. Both exist to end a stuck turn; neither can fire while the
   * turn has work in flight, so no clock can cut live work short.
   */
  private readonly turnInputCloseTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly turnInputHoldDeadlines = new Map<string, ReturnType<typeof setTimeout>>()
  /** Tool calls this turn process started and has not reported a result for. */
  private readonly liveToolCalls = new Map<string, Set<string>>()
  /**
   * Work this turn process launched that reports back on the SAME stdin: a
   * background sub-agent, or a command the CLI moved to the background. The
   * process stays alive for both and every approval in that report needs this
   * pipe, so the turn is not over while either is live.
   */
  private readonly backgroundWork = new BackgroundWorkRegistry<ClaudeBackgroundWork>()
  /**
   * Turns whose result already arrived while a backgrounded command was live.
   *
   * The CLI resumes such a turn by injecting a user message of its own, and that
   * message is the proof the command finished. A user record inside the turn
   * itself proves nothing (it is a tool result), so only a session in this set
   * can settle a command from one.
   */
  private readonly backgroundCommandWakes = new Set<string>()
  /**
   * Steers written into the CURRENT turn process that have not produced their
   * own result yet. The CLI can answer the interrupted message with a result
   * and then go on to work the steer, so that first result is not the end of
   * the turn: closing stdin there refused every tool call the steer needed.
   */
  private readonly pendingSteerResults = new Map<string, number>()
  /** Held while a first-party session spawn may be refreshing the credential. */
  private authSlotHeld = false
  /** Resolved when the current credential-refresh window closes. */
  private authSlot: Promise<void> = Promise.resolve()
  private usageProbeSequence = 0

  constructor(
    storage: StorageEngine,
    private readonly baseUrlProviders?: BaseUrlProviderService,
    private readonly secretVault?: SecretsService,
    private readonly accountEnvironment: NodeJS.ProcessEnv = {}
  ) {
    super(storage)
  }

  async listProviders(projectPath: string): Promise<ProviderCatalog[]> {
    let anthropicCatalog: ProviderCatalog
    try {
      const models = await this.runAuthSerialized(() =>
        discoverClaudeModels(projectPath, this.accountEnvironment)
      )
      if (models.length === 0) throw new Error('Claude Code returned no account-selectable models')
      anthropicCatalog = {
        id: 'anthropic',
        name: 'Anthropic',
        harnessId: 'claude-code',
        models
      }
    } catch (error) {
      Logger.info('Claude Code model discovery fell back to the account default', {
        error: error instanceof Error ? error.message : String(error)
      })
      anthropicCatalog = {
        id: 'anthropic',
        name: 'Anthropic',
        harnessId: 'claude-code',
        models: [fallbackClaudeModel()],
        catalogStatus: 'unavailable',
        catalogMessage: 'Claude Code could not report account-selectable models; using Default.'
      }
    }
    if (!this.baseUrlProviders) return [anthropicCatalog]
    const customProviders = await this.baseUrlProviders.listEnabled(this.id)
    if (customProviders.length === 0) return [anthropicCatalog]
    return [
      anthropicCatalog,
      ...customProviders.map((custom) => ({
        id: custom.id,
        name: custom.name,
        harnessId: 'claude-code',
        models: custom.models.map((model) => ({
          id: model.id,
          providerId: custom.id,
          name: model.name || model.id,
          reasoning: model.reasoning,
          thinkingPresets: model.reasoning
            ? (model.thinkingPresets ?? THINKING_PRESETS)
            : undefined,
          attachment: model.vision !== false,
          toolcall: true,
          ...(model.contextWindow ? { contextWindow: model.contextWindow } : {})
        }))
      }))
    ]
  }

  override async listCommands(): Promise<HarnessCommand[]> {
    return CLAUDE_NON_INTERACTIVE_COMMANDS.map((command) => ({ ...command }))
  }

  override async runCommand(
    projectPath: string,
    sessionId: string,
    command: HarnessCommand,
    args: string,
    settings: ThreadSettings
  ): Promise<void> {
    const trimmedArgs = args.trim()
    if (command.source !== 'skill' && CLAUDE_COMMANDS_REQUIRING_ARGUMENTS.has(command.name)) {
      if (!trimmedArgs) {
        throw new Error(`/${command.name} requires arguments in ${this.name}`)
      }
    }
    const text = `/${command.name}${trimmedArgs ? ` ${trimmedArgs}` : ''}`
    await this.sendPrompt(projectPath, {
      sessionId,
      settings,
      text,
      attachments: []
    })
  }

  /**
   * Compact the thread by resuming Claude's native session with the `/compact`
   * slash command in a one-shot print process. Claude writes its own
   * `compact_boundary` record into the resumed session and emits it on the
   * stream, which the record parser mirrors as a compaction checkpoint; the
   * normal turn machinery then reports idle. Throws when the session has no
   * native id yet (nothing to resume) or Claude reports "no messages".
   */
  async compactSession(
    projectPath: string,
    sessionId: string,
    settings: ThreadSettings
  ): Promise<void> {
    const session = await this.requireSession(projectPath, sessionId)
    if (!session.nativeSessionId) {
      throw new Error('No Claude Code session is available to compact yet')
    }
    this.emit({ type: 'session.status', sessionId, status: { state: 'working' } })
    try {
      await this.sendPrompt(projectPath, {
        sessionId,
        settings,
        text: '/compact',
        attachments: []
      })
    } catch (error) {
      this.emit({ type: 'session.idle', sessionId })
      throw error
    }
  }

  /** Haiku is Claude Code's single cheap auxiliary candidate. */
  private async cheapAnthropicCandidates(_projectPath: string): Promise<TitleModelCandidate[]> {
    void _projectPath
    // The stable alias is attempted directly. The shared one-shot runner adds
    // the conversation model as the only fallback on timeout or failure.
    return [{ providerId: 'anthropic', modelId: 'haiku' }]
  }

  async generateTitle(projectPath: string, options: GenerateTitleOptions): Promise<string | null> {
    if (!(await this.auxiliaryTransportReady(options))) return null
    return this.generateTitleWithCandidates(
      projectPath,
      options,
      options.candidates ?? (await this.cheapAnthropicCandidates(projectPath))
    )
  }

  async provideCheapModel(
    projectPath: string,
    request: CheapModelRequest
  ): Promise<CheapModelResult> {
    if (!(await this.auxiliaryTransportReady(request))) {
      return { text: null, attempts: [] }
    }
    return super.provideCheapModel(projectPath, request)
  }

  /** Cheapest first-party candidates for any auxiliary one-shot run. */
  protected override async cheapCandidateModels(
    projectPath: string
  ): Promise<TitleModelCandidate[]> {
    return this.cheapAnthropicCandidates(projectPath)
  }

  /**
   * Authentication/transport gate shared by auxiliary one-shot runs. Non-Anthropic
   * providers always pass; first-party runs require the parent session's
   * authenticated transport.
   */
  private async auxiliaryTransportReady(
    options: GenerateTitleOptions | CheapModelRequest
  ): Promise<boolean> {
    const firstParty = !options.settings.providerId || options.settings.providerId === 'anthropic'
    if (
      !firstParty ||
      !options.parentSessionId ||
      (await this.waitForParentAuthentication(options.parentSessionId))
    ) {
      return true
    }
    // Silent nulls here made auxiliary runs (titles, summaries) undiagnosable.
    Logger.dev('Claude Code auxiliary transport gate: parent session not authenticated')
    return false
  }

  /** Append user input to Claude's realtime stream while its turn is active. */
  async steerPrompt(projectPath: string, options: SteerPromptOptions): Promise<void> {
    const session = await this.requireSession(projectPath, options.sessionId)
    // A steer that lands after the final result finds stdin already closed:
    // writing there drops it silently and the turn settles without it. Resume
    // the session with the steer as its own turn instead, which respawns the
    // CLI and rebuilds its whole environment.
    if (!this.activeInputOpen(session.id)) return super.steerPrompt(projectPath, options)
    // A steer is part of the running turn, so it either lands on the live
    // stream or fails as a steer the engine can resend as a new turn. It never
    // waits on a pipe the CLI stopped reading.
    await this.writeActiveInputWithin(
      session.id,
      await claudeStreamInput(options.text, options.attachments, 'now')
    )
    this.pendingSteerResults.set(session.id, (this.pendingSteerResults.get(session.id) ?? 0) + 1)
    this.appendUserMessage(session, options)
    await this.persistSession(session)
  }

  /**
   * A live process is not a steerable turn.
   *
   * Claude keeps its process alive after a result while background agents run,
   * but it ends stdin at the end of a turn. A steer needs the open stream, so
   * an ended input must read as "start a new turn" instead of "steer the old
   * one"   otherwise the message is written into a pipe nobody reads.
   */
  override acceptsSteer(sessionId: string): boolean {
    return this.activeInputOpen(sessionId)
  }

  override async replyPermission(
    _projectPath: string,
    requestId: string,
    reply: PermissionReply,
    message?: string,
    sessionId?: string
  ): Promise<void> {
    const pending = this.pendingClaudePermissions.get(requestId)
    const targetSessionId = sessionId ?? pending?.sessionId
    if (!targetSessionId || !pending)
      throw new Error(`Claude permission request is no longer pending: ${requestId}`)
    const response = {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: {
          behavior: reply === 'reject' ? 'deny' : 'allow',
          ...(reply === 'reject' ? {} : { updatedInput: pending.input }),
          ...(message ? { message } : {})
        }
      }
    }
    try {
      await this.writeActiveInputWithin(targetSessionId, `${JSON.stringify(response)}\n`)
    } catch (error) {
      if (!(error instanceof TurnInputClosedError)) throw error
      // The turn that asked is gone, so the decision can never reach it. Drop
      // the card instead of leaving the engine waiting on a permission whose
      // tool call is already dead.
      this.pendingClaudePermissions.delete(requestId)
      throw new PermissionRequestGoneError(targetSessionId, requestId, this.name)
    }
    this.pendingClaudePermissions.delete(requestId)
  }

  override async replyToQuestion(
    _projectPath: string,
    sessionId: string,
    requestId: string,
    answers: string[][]
  ): Promise<void> {
    const request = this.pendingClaudeQuestions.get(requestId)
    if (!request || request.sessionId !== sessionId) {
      throw new QuestionRequestGoneError(sessionId, requestId, this.name)
    }
    const answersByPrompt = Object.fromEntries(
      request.questions.map((question, index) => [
        question.prompt,
        (answers[index] ?? []).join(', ')
      ])
    )
    this.writeQuestionResponse(sessionId, requestId, async () => {
      if (request.transport === 'control') {
        await this.writeActiveInputWithin(
          request.sessionId,
          `${JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: request.controlRequestId,
              response: {
                behavior: 'allow',
                updatedInput: { ...request.input, answers: answersByPrompt }
              }
            }
          })}\n`
        )
      } else {
        await this.writeClaudeToolResult(
          request.sessionId,
          request.callId,
          JSON.stringify({ answers: answersByPrompt })
        )
      }
    })
    this.pendingClaudeQuestions.delete(requestId)
  }

  override async rejectQuestion(
    _projectPath: string,
    sessionId: string,
    requestId: string
  ): Promise<void> {
    const request = this.pendingClaudeQuestions.get(requestId)
    if (!request || request.sessionId !== sessionId) {
      throw new QuestionRequestGoneError(sessionId, requestId, this.name)
    }
    this.writeQuestionResponse(sessionId, requestId, async () => {
      if (request.transport === 'control') {
        await this.writeActiveInputWithin(
          request.sessionId,
          `${JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: request.controlRequestId,
              response: { behavior: 'deny', message: 'The user dismissed this question.' }
            }
          })}\n`
        )
      } else {
        await this.writeClaudeToolResult(
          request.sessionId,
          request.callId,
          'The user dismissed this question.',
          true
        )
      }
    })
    this.pendingClaudeQuestions.delete(requestId)
  }

  /**
   * Deliver one question answer, or fail it as a turn that is already over.
   *
   * An answer that cannot reach the harness must not stay pending: the engine
   * turns this error into a resume with the user's decision, so the choice is
   * still honored instead of being lost to a closed pipe.
   */
  private async writeQuestionResponse(
    sessionId: string,
    requestId: string,
    write: () => Promise<void>
  ): Promise<void> {
    if (!this.activeInputOpen(sessionId)) {
      this.pendingClaudeQuestions.delete(requestId)
      throw new InactiveQuestionTurnError(sessionId, requestId, this.name)
    }
    try {
      await write()
    } catch (error) {
      if (!(error instanceof TurnInputClosedError)) throw error
      this.pendingClaudeQuestions.delete(requestId)
      throw new InactiveQuestionTurnError(sessionId, requestId, this.name)
    }
  }

  /** Write a tool result to the live turn, failing fast when it cannot land. */
  private async writeClaudeToolResult(
    sessionId: string,
    callId: string,
    content: string,
    isError = false
  ): Promise<void> {
    const message = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: callId,
            content,
            ...(isError ? { is_error: true } : {})
          }
        ]
      },
      parent_tool_use_id: null
    }
    await this.writeActiveInputWithin(sessionId, `${JSON.stringify(message)}\n`)
  }

  /** A result record must not close stdin while Claude still awaits host input. */
  private hasPendingInteraction(sessionId: string): boolean {
    return (
      [...this.pendingClaudeQuestions.values()].some(
        (request) => request.sessionId === sessionId
      ) ||
      [...this.pendingClaudePermissions.values()].some((request) => request.sessionId === sessionId)
    )
  }

  protected override normalizeInteractionEvents(
    sessionId: string,
    events: SessionAgentEvent[]
  ): SessionAgentEvent[] {
    const normalized = super.normalizeInteractionEvents(sessionId, events).map((event) => {
      if (event.type !== 'question.asked' || event.metadata?.['transport'] !== 'control') {
        return event
      }
      const fallback = [...this.pendingClaudeQuestions.entries()].find(
        ([, request]) =>
          request.sessionId === sessionId &&
          request.transport === 'tool_result' &&
          sameClaudeQuestions(request.questions, event.questions)
      )
      return fallback ? { ...event, requestId: fallback[0] } : event
    })
    for (const event of normalized) {
      if (event.type === 'permission.asked' && event.permission.id) {
        const input = record(event.permission.metadata['input']) ?? {}
        this.pendingClaudePermissions.set(event.permission.id, { sessionId, input })
      }
      if (event.type === 'question.asked') {
        const input = record(event.metadata?.['input'])
        if (event.metadata?.['transport'] === 'control' && input) {
          this.pendingClaudeQuestions.set(event.requestId, {
            sessionId,
            questions: event.questions,
            transport: 'control',
            input,
            controlRequestId: string(event.metadata['controlRequestId']) ?? event.requestId
          })
        } else if (event.tool) {
          this.pendingClaudeQuestions.set(event.requestId, {
            sessionId,
            questions: event.questions,
            transport: 'tool_result',
            callId: event.tool.callID
          })
        }
      }
    }
    return normalized
  }

  async prepareUtilityRuntime(
    request: UtilityRuntimePreparationRequest
  ): Promise<UtilityRuntimeOverlay> {
    const mcpServers: Record<string, Record<string, unknown>> = {}
    const keys = new Set<string>()
    for (const { utility, binding } of request.resolvedUtilities) {
      if (utility.kind !== 'mcp') continue
      const baseKey = utilityKey(binding.transportName ?? utility.name)
      let key = baseKey
      for (let suffix = 2; keys.has(key); suffix += 1) key = `${baseKey}-${suffix}`
      keys.add(key)

      const config = utility.config
      if (config.transport === 'stdio') {
        if (!config.command) {
          throw new TypeError(`Claude MCP utility "${utility.name}" requires a command`)
        }
        mcpServers[key] = {
          type: 'stdio',
          command: config.command,
          args: [...(config.args ?? [])],
          env: { ...(config.environment ?? {}) }
        }
        continue
      }
      if (!config.url) {
        throw new TypeError(`Claude MCP utility "${utility.name}" requires a URL`)
      }
      mcpServers[key] = {
        type: config.transport,
        url: config.url
      }
    }

    if (Object.keys(mcpServers).length === 0) return {}
    // The turn's gateway also carries the env hook: a ruled value never sits in the
    // agent's session, so a command its rule admits is run by the app instead.
    const gatewayUtility = request.resolvedUtilities.find(({ utility }) =>
      utility.id.startsWith(GATEWAY_UTILITY_ID_PREFIX)
    )?.utility
    const gateway = gatewayUtility?.kind === 'mcp' ? gatewayUtility.config : undefined
    const bridgeUrl = gateway?.environment?.['CODEINOVEN_UTILITY_BRIDGE_URL']
    const bridgeToken = gateway?.environment?.['CODEINOVEN_UTILITY_BRIDGE_TOKEN']
    return {
      args: ['--mcp-config', '{{config:claude-mcp}}', '--strict-mcp-config'],
      configFiles: [
        {
          id: 'claude-mcp',
          relativePath: 'claude/mcp.json',
          content: JSON.stringify({ mcpServers }, null, 2)
        },
        ...(bridgeUrl && bridgeToken
          ? [
              {
                id: CLAUDE_ENV_HOOK_CONFIG_ID,
                relativePath: CLAUDE_ENV_HOOK_RELATIVE_PATH,
                content: claudeEnvHookScript(bridgeUrl, bridgeToken)
              }
            ]
          : [])
      ]
    }
  }

  protected async ensureCliReady(projectPath: string): Promise<void> {
    const release = await this.oneShotSpawnGate.acquire()
    try {
      await runHarnessCommand('claude', ['--version'], {
        cwd: projectPath,
        env: buildClaudeEnvironment(this.accountEnvironment),
        timeoutMs: 10_000
      })
    } finally {
      release()
    }
  }

  /** Claude Code accepts ephemeral settings JSON, avoiding global or project config writes. */
  protected async buildTurnCommand(
    _projectPath: string,
    session: PersistentCliSession,
    options: SendPromptOptions
  ): Promise<CliTurnCommand> {
    // A new turn spawns a fresh CLI process, so the previous turn is over by
    // definition and every background agent and tool call it launched died with
    // it. Its stuck-turn guard belongs to that process, not to this one.
    this.cancelTurnInputClose(session.id)
    this.backgroundWork.clearSession(session.id)
    this.backgroundCommandWakes.delete(session.id)
    this.liveToolCalls.delete(session.id)
    // Pre-flight auth gate at message-send time (buildTurnCommand runs per turn,
    // never on thread open). For first-party Anthropic turns, probe the CLI's
    // stored credential so the CLI's own silent OAuth refresh is triggered up
    // front; if it genuinely cannot authenticate, fail with a clean early
    // authentication issue instead of a confusing mid-turn authentication_failed.
    const firstParty = !options.settings.providerId || options.settings.providerId === 'anthropic'
    if (firstParty && !this.isTitleSession(session.id)) {
      const releaseSpawn = await this.oneShotSpawnGate.acquire()
      try {
        const authenticated = await this.probeFirstPartyAuthentication(_projectPath)
        if (!authenticated) {
          throw new Error('Claude Code sign-in required. Sign in, then retry this message.')
        }
      } finally {
        releaseSpawn()
      }
    }
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--permission-prompt-tool',
      'stdio',
      '--verbose',
      '--include-partial-messages',
      '--forward-subagent-text',
      '--thinking-display',
      'summarized'
    ]
    if (session.nativeSessionId) args.push('--resume', session.nativeSessionId)
    const fastInference =
      options.settings.inferenceMode === 'fast' && options.settings.providerId === 'anthropic'
    const selectedModelId = fastInference
      ? fastSelectionModelId(options.settings.harnessId, options.settings.modelId)
      : options.settings.modelId
    const modelId =
      firstParty && options.settings.contextWindow === 1_000_000
        ? `${selectedModelId.replace(/\[1m\]$/u, '')}[1m]`
        : firstParty && options.settings.contextWindow === 200_000
          ? selectedModelId.replace(/\[1m\]$/u, '')
          : selectedModelId
    if (modelId) args.push('--model', modelId)
    args.push('--effort', claudeEffort(options.settings.thinkingLevel))
    const envHook = claudeEnvHookSettings(
      this.utilityRuntime(session.id)?.configPaths[CLAUDE_ENV_HOOK_CONFIG_ID]
    )
    args.push(
      '--settings',
      JSON.stringify({ showThinkingSummaries: true, fastMode: fastInference, ...(envHook ?? {}) })
    )
    if (
      options.readOnly &&
      options.allowedTools?.every((tool) => ['read', 'glob', 'grep'].includes(tool)) &&
      options.allowedTools.includes('read')
    ) {
      args.push('--strict-mcp-config', '--disable-slash-commands', '--setting-sources', 'user')
    }
    if (options.systemPrompt) args.push('--append-system-prompt', options.systemPrompt)
    if (options.allowedTools !== undefined)
      args.push('--tools', options.allowedTools.map(claudeToolName).join(','))
    else if (options.readOnly && !isReadOnlyLevel(options.settings.permissionLevel))
      args.push('--tools', 'Read,Glob,Grep,WebFetch,WebSearch')
    if (options.structuredOutput)
      args.push('--json-schema', JSON.stringify(options.structuredOutput.schema))
    if (isUnrestrictedLevel(options.settings.permissionLevel))
      args.push('--permission-mode', 'bypassPermissions')
    else args.push('--permission-mode', 'manual')
    const env = await this.customProviderEnv(options.settings.providerId)
    if (firstParty && options.settings.contextWindow) {
      env.CLAUDE_CODE_DISABLE_1M_CONTEXT = options.settings.contextWindow === 200_000 ? '1' : '0'
    }
    const input = await claudeStreamInput(options.text, options.attachments)
    const trackAuthentication =
      !this.isTitleSession(session.id) &&
      (!options.settings.providerId || options.settings.providerId === 'anthropic')
    if (trackAuthentication) this.beginAuthenticationReadiness(session.id)
    return {
      command: 'claude',
      args,
      input,
      keepInputOpen: true,
      env,
      provenanceModelId: resolveFastModelId(modelId, fastInference ? 'fast' : 'normal'),
      ...(trackAuthentication
        ? {
            onJsonRecord: (value: unknown) => {
              const result = claudeAuthenticationResult(value)
              if (result !== undefined) this.settleAuthenticationReadiness(session.id, result)
            }
          }
        : {}),
      onProcessExit: () => {
        this.settleSubagentPartsOnProcessExit(session)
        if (trackAuthentication) this.settleAuthenticationReadiness(session.id, false)
      }
    }
  }

  /**
   * Close a turn's input when the turn is over, and never before.
   *
   * A turn is over when the provider produced its result, no permission prompt
   * or question is still awaiting an answer, and no background work this process
   * launched is still running. Every one of those still asks the host for tools,
   * and every answer travels back on this same pipe   a backgrounded command is
   * the case that used to be missed, because the CLI moves a slow call to the
   * background and then wakes this very process to finish the job.
   */
  private closeTurnInputIfIdle(sessionId: string): void {
    if (this.hasPendingInteraction(sessionId)) return
    if (this.backgroundWork.has(sessionId)) return
    this.closeActiveInput(sessionId)
  }

  /**
   * Whether the turn has work in flight that a clock must never interrupt.
   *
   * Two things are proof of life on this pipe: a card the host has not answered
   * yet (the CLI is blocked on us, not on itself) and a tool call this process
   * started whose result it has not reported (the work is running right now and
   * a long build emits nothing for an hour). Silence with either of them is
   * normal, so the stuck-turn deadlines re-arm instead of firing.
   */
  private turnInputIsActive(sessionId: string): boolean {
    if (this.hasPendingInteraction(sessionId)) return true
    return (this.liveToolCalls.get(sessionId)?.size ?? 0) > 0
  }

  /**
   * Guard a finished turn against a background agent that never reports back.
   *
   * After a result the process lives on only for agents that may still talk to
   * it. When they go silent forever the CLI waits on a promise nothing settles,
   * the thread shows working, and only a restart ends it   this deadline is what
   * ends it instead. The deadline is re-checked against live work when it fires,
   * so it can end a wedged wait but never a twenty-minute tool call.
   */
  private scheduleTurnInputClose(sessionId: string): void {
    this.cancelTurnInputClose(sessionId)
    const grace = setTimeout(() => {
      this.turnInputCloseTimers.delete(sessionId)
      if (!this.activeSessionIds().includes(sessionId)) return
      if (this.turnInputIsActive(sessionId)) {
        this.scheduleTurnInputClose(sessionId)
        return
      }
      this.endStuckTurn(sessionId, 'a background agent stopped reporting')
    }, CLAUDE_LINGER_CLOSE_GRACE_MS)
    grace.unref?.()
    this.turnInputCloseTimers.set(sessionId, grace)
    const hold = setTimeout(() => {
      this.turnInputHoldDeadlines.delete(sessionId)
      if (!this.activeSessionIds().includes(sessionId)) return
      if (this.turnInputIsActive(sessionId)) {
        this.scheduleTurnInputClose(sessionId)
        return
      }
      this.endStuckTurn(sessionId, 'the finished turn kept emitting output but ran no tool')
    }, CLAUDE_LINGER_MAX_HOLD_MS)
    hold.unref?.()
    this.turnInputHoldDeadlines.set(sessionId, hold)
  }

  private cancelTurnInputClose(sessionId: string): void {
    const grace = this.turnInputCloseTimers.get(sessionId)
    if (grace) {
      clearTimeout(grace)
      this.turnInputCloseTimers.delete(sessionId)
    }
    const hold = this.turnInputHoldDeadlines.get(sessionId)
    if (hold) {
      clearTimeout(hold)
      this.turnInputHoldDeadlines.delete(sessionId)
    }
  }

  /**
   * End a turn that cannot finish on its own, so the CLI exits and the thread
   * stops reporting work nobody is doing.
   */
  private endStuckTurn(sessionId: string, reason: string): void {
    Logger.info('Ending a stuck Claude Code turn', { sessionId, reason })
    this.closeActiveInput(sessionId)
  }

  private beginAuthenticationReadiness(sessionId: string): void {
    let resolveReadiness: (authenticated: boolean) => void = () => undefined
    const promise = new Promise<boolean>((resolve) => {
      resolveReadiness = resolve
    })
    this.authenticationReadiness.set(sessionId, {
      promise,
      resolve: resolveReadiness,
      settled: false
    })
  }

  private settleAuthenticationReadiness(sessionId: string, authenticated: boolean): void {
    const readiness = this.authenticationReadiness.get(sessionId)
    if (!readiness || readiness.settled) return
    readiness.settled = true
    readiness.resolve(authenticated)
  }

  private async waitForParentAuthentication(sessionId: string): Promise<boolean> {
    const readiness = this.authenticationReadiness.get(sessionId)
    if (!readiness) return false
    const authenticated = await readiness.promise
    if (this.authenticationReadiness.get(sessionId) === readiness) {
      this.authenticationReadiness.delete(sessionId)
    }
    return authenticated
  }

  /**
   * Serialize the credential-refresh window for first-party session spawns.
   * Claude Code's macOS keychain OAuth store races when two processes refresh
   * a single-use token concurrently and the loser wipes the shared credential
   * (anthropics/claude-code#76905), forcing repeated re-logins. Every first-party
   * process passes through the startup gate because a prior authentication does
   * not reveal the access token's remaining lifetime. Custom base-URL providers
   * never share the Anthropic OAuth credential, so they bypass the gate entirely.
   */
  override async sendPrompt(projectPath: string, opts: SendPromptOptions): Promise<void> {
    const firstParty = !opts.settings.providerId || opts.settings.providerId === 'anthropic'
    if (!firstParty) {
      await super.sendPrompt(projectPath, opts)
      return
    }
    const release = await this.acquireAuthSlot()
    this.authenticatedSessions.delete(opts.sessionId)
    try {
      await super.sendPrompt(projectPath, opts)
      await this.waitForAuthConfirmation(opts.sessionId)
    } finally {
      release()
    }
  }

  /**
   * Claim the credential-refresh window, waiting for any in-flight window to
   * close first. The window covers the CLI's silent OAuth refresh at process
   * startup   only one first-party spawn may be inside it at a time.
   */
  private async acquireAuthSlot(): Promise<() => void> {
    for (;;) {
      if (this.authSlotHeld) {
        await this.authSlot
        continue
      }
      this.authSlotHeld = true
      break
    }
    let release: (() => void) | undefined
    this.authSlot = new Promise<void>((resolve) => (release = resolve))
    const releaseCrossProcess = await this.crossProcessAuthLock.acquire()
    return () => {
      releaseCrossProcess()
      release?.()
      this.authSlotHeld = false
    }
  }

  /**
   * Run an auth-touching CLI operation under the credential-refresh gate. A
   * successful process start proves only that the access token works at that
   * instant; it does not reveal when the token expires. Every new process must
   * therefore pass through this short startup gate. The one-shot spawn gate
   * then bounds concurrent short-lived claude spawns (auth probe, usage refresh,
   * model discovery) so they cannot exhaust the process file-descriptor table
   * and fail later spawns with `EBADF`.
   *
   * Lock ordering: the auth slot is always acquired before the spawn gate
   * (sendPrompt → buildTurnCommand probe follows the same order), so no path
   * ever holds the gate while waiting for the auth slot.
   */
  private async runAuthSerialized<T>(operation: () => Promise<T>): Promise<T> {
    const releaseAuth = await this.acquireAuthSlot()
    try {
      const releaseSpawn = await this.oneShotSpawnGate.acquire()
      try {
        return await operation()
      } finally {
        releaseSpawn()
      }
    } finally {
      releaseAuth()
    }
  }

  /**
   * Hold the credential-refresh window until the guarded session proves
   * authentication, exits, or the bound expires   the window in which the CLI
   * may refresh the shared keychain credential. Resolving early on
   * authentication lets the next concurrent spawn proceed without a refresh.
   */
  private async waitForAuthConfirmation(sessionId: string): Promise<void> {
    const deadline = Date.now() + AUTH_CONFIRM_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (this.authenticatedSessions.has(sessionId)) return
      if (!this.activeSessionIds().includes(sessionId)) return
      await new Promise<void>((resolve) => setTimeout(resolve, AUTH_CONFIRM_POLL_MS))
    }
  }

  /**
   * Pre-flight probe of the first-party Anthropic credential. Shells
   * `claude auth status --json` and trusts its `loggedIn` verdict, letting the
   * CLI's own silent OAuth refresh run before a turn is dispatched. The result
   * is cached per project for a short window so a session's consecutive
   * messages do not each re-spawn the CLI. On any probe failure (CLI missing,
   * timeout, unparseable output) we assume authenticated so the turn still has
   * a chance to report the real error mid-stream rather than being silently
   * blocked by an unreliable pre-check.
   */
  private async probeFirstPartyAuthentication(projectPath: string): Promise<boolean> {
    const now = Date.now()
    const cached = this.authProbeCache.get(projectPath)
    if (cached && now - cached.at < PRE_FLIGHT_AUTH_PROBE_TTL_MS) return cached.authenticated
    let authenticated: boolean
    if (process.platform !== 'win32') {
      authenticated = await new Promise<boolean>((resolve) => {
        try {
          execFile(
            'claude',
            ['auth', 'status', '--json'],
            {
              cwd: projectPath,
              env: buildClaudeEnvironment(this.accountEnvironment),
              timeout: PRE_FLIGHT_AUTH_PROBE_TIMEOUT_MS,
              maxBuffer: 1024 * 1024
            },
            (error, stdout) => {
              if (error) {
                resolve(true)
                return
              }
              try {
                const parsed = JSON.parse(stdout) as { loggedIn?: unknown }
                resolve(parsed['loggedIn'] === true)
              } catch {
                resolve(true)
              }
            }
          )
        } catch {
          resolve(true)
        }
      })
    } else {
      try {
        const { stdout } = await runHarnessCommand('claude', ['auth', 'status', '--json'], {
          cwd: projectPath,
          env: buildClaudeEnvironment(this.accountEnvironment),
          timeoutMs: PRE_FLIGHT_AUTH_PROBE_TIMEOUT_MS,
          maxOutputBytes: 1024 * 1024
        })
        const parsed = JSON.parse(stdout) as { loggedIn?: unknown }
        authenticated = parsed['loggedIn'] === true
      } catch {
        // Fail open so the turn still has a chance to report the real error.
        authenticated = true
      }
    }
    this.authProbeCache.delete(projectPath)
    if (authenticated) this.authProbeCache.set(projectPath, { authenticated, at: now })
    return authenticated
  }

  /**
   * Current authentication state of the shared first-party credential, probed
   * through the credential-refresh gate so a thread-open check can never race
   * a concurrent refresh (anthropics/claude-code#76905). Probe failures are
   * reported as authenticated so real errors still surface at message time.
   */
  async getAuthStatus(projectPath: string): Promise<HarnessAuthStatus> {
    const authenticated = await this.runAuthSerialized(() =>
      this.probeFirstPartyAuthentication(projectPath)
    )
    if (!authenticated) {
      return {
        state: 'unauthenticated',
        accounts: [],
        detail: 'Claude Code could not authenticate with the stored credential.'
      }
    }
    return {
      state: 'authenticated',
      accounts: [
        {
          id: 'anthropic',
          providerId: 'anthropic',
          label: 'Anthropic',
          method: 'oauth',
          active: true
        }
      ]
    }
  }

  /**
   * Route a custom base-URL provider into Claude Code's env when the selected
   * provider is one of our custom endpoints. Claude Code supports a single
   * active endpoint per process, so only the selected provider is applied.
   */
  private async customProviderEnv(providerId: string): Promise<NodeJS.ProcessEnv> {
    const env = buildClaudeEnvironment(this.accountEnvironment)
    if (!this.baseUrlProviders || !this.secretVault || !providerId) return env
    const provider = await this.baseUrlProviders.getProvider(this.id, providerId)
    if (!provider || provider.harnessId !== this.id || !provider.enabled) return env
    env['ANTHROPIC_BASE_URL'] = provider.baseURL
    if (provider.apiKeyRef) {
      const apiKey = await this.secretVault.resolve(provider.apiKeyRef)
      if (apiKey) env['ANTHROPIC_AUTH_TOKEN'] = apiKey
    }
    return env
  }

  private readUsageFromActiveSession(sessionId: string): Promise<Record<string, unknown> | null> {
    const existing = this.activeUsageProbes.get(sessionId)
    if (existing) return existing.promise

    const sequence = ++this.usageProbeSequence
    const usageRequestId = `codeinoven-usage-${sequence}`
    const contextRequestId = `codeinoven-context-${sequence}`
    let resolveProbe: (value: Record<string, unknown> | null) => void = () => undefined
    const promise = new Promise<Record<string, unknown> | null>((resolve) => {
      resolveProbe = resolve
    })
    const probe: ClaudeUsageProbe = {
      usageRequestId,
      contextRequestId,
      rateLimitsPayload: null,
      rateLimitsResponded: false,
      contextPayload: null,
      contextResponded: false,
      timer: setTimeout(() => this.finishActiveUsageProbe(sessionId), CLAUDE_USAGE_TIMEOUT_MS),
      promise,
      resolve: resolveProbe
    }
    this.activeUsageProbes.set(sessionId, probe)
    try {
      this.writeActiveInput(
        sessionId,
        `${JSON.stringify({
          type: 'control_request',
          request_id: usageRequestId,
          request: CLAUDE_USAGE_REQUEST
        })}\n`
      )
      this.writeActiveInput(
        sessionId,
        `${JSON.stringify({
          type: 'control_request',
          request_id: contextRequestId,
          request: { subtype: 'get_context_usage' }
        })}\n`
      )
    } catch {
      this.finishActiveUsageProbe(sessionId)
    }
    return promise
  }

  /** Settle with whatever answered, so a missing context reading never discards quota. */
  private finishActiveUsageProbe(sessionId: string): void {
    const probe = this.activeUsageProbes.get(sessionId)
    if (!probe) return
    this.activeUsageProbes.delete(sessionId)
    clearTimeout(probe.timer)
    probe.resolve(
      probe.rateLimitsResponded
        ? { rateLimits: probe.rateLimitsPayload, context: probe.contextPayload }
        : null
    )
  }

  private captureActiveUsageResponse(
    sessionId: string,
    entry: Record<string, unknown> | null
  ): void {
    const probe = this.activeUsageProbes.get(sessionId)
    if (!probe || entry?.['type'] !== 'control_response') return
    const response = record(entry['response'])
    const inner = record(response?.['response'])
    const requestId = string(response?.['request_id'])
    if (requestId === probe.usageRequestId) {
      probe.rateLimitsResponded = true
      const rateLimits = record(inner?.['rate_limits'])
      probe.rateLimitsPayload =
        inner?.['rate_limits_available'] === true && rateLimits ? inner : null
    } else if (requestId === probe.contextRequestId) {
      probe.contextResponded = true
      probe.contextPayload = inner
    } else {
      return
    }

    if (!probe.rateLimitsResponded) return
    if (probe.rateLimitsPayload === null || probe.contextResponded) {
      this.finishActiveUsageProbe(sessionId)
    } else {
      clearTimeout(probe.timer)
      probe.timer = setTimeout(
        () => this.finishActiveUsageProbe(sessionId),
        CLAUDE_CONTEXT_GRACE_MS
      )
    }
  }

  /**
   * Map a `get_usage` / `get_context_usage` answer onto the shared shape.
   *
   * `conversation` names the live session the answer was read from, and it is
   * the only thing that makes `contextUsed` trustworthy: occupancy describes
   * ONE conversation, so a process that holds no conversation (a freshly
   * spawned probe) can only report account-wide quota. Passing `null` keeps
   * that answer's rate limits and drops its context reading.
   */
  private mapAccountUsage(
    telemetry: Record<string, unknown> | null,
    conversation: { sessionId: string } | null
  ): ClaudeAccountUsage | null {
    if (!telemetry) return null
    const usage = record(telemetry['rateLimits'])
    const context = record(telemetry['context'])
    const rateLimits = usage ? rateLimitWindows(usage['rate_limits'], 'percent') : []
    const describesConversation = conversation !== null && context !== null
    if (rateLimits.length === 0 && !describesConversation) return null
    const contextWindow = describesConversation
      ? numberProperty(context, 'maxTokens', 'max_tokens')
      : undefined
    const contextUsed = describesConversation
      ? numberProperty(context, 'totalTokens', 'total_tokens')
      : undefined
    return {
      rateLimits,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(contextUsed === undefined ? {} : { contextUsed })
    }
  }

  /**
   * Fetch the account's current plan rate-limit windows and live context-window
   * usage on demand via control requests (context only from the thread's own session).
   * These run WITHOUT a model turn (`total_api_duration_ms` stays 0), so the
   * battery can show live quota and the context percent for old threads whose
   * turns predate capture. Returns null when the session has no plan limits
   * (API key, Bedrock, Vertex) or on any failure.
   */
  async readAccountUsage(
    projectPath: string,
    _providerId?: string,
    conversationSessionId?: string
  ): Promise<ClaudeAccountUsage | null> {
    // Context occupancy is a property of ONE conversation, so only the session
    // bound to the thread asking for this reading may state it. Any other live
    // process   another thread's session, a title run, a warmed wrapper that
    // has not sent a prompt yet   holds somebody else's window (usually just a
    // system prompt), and reading it as this thread's occupancy is what made a
    // hover on an empty thread show 17%. Those sessions still cannot answer for
    // this one, so the reading is simply not attributed.
    const owningSessionId =
      conversationSessionId &&
      !this.isAuxiliarySession(conversationSessionId) &&
      this.activeSessionIds().includes(conversationSessionId)
        ? conversationSessionId
        : undefined
    if (owningSessionId) {
      const live = await this.readUsageFromActiveSession(owningSessionId)
      if (live) return this.mapAccountUsage(live, { sessionId: owningSessionId })
      // No answer means the turn's process is exiting or stuck: ask a fresh one.
    }
    try {
      const prepared = await prepareHarnessInvocation(
        'claude',
        ['--print', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'],
        { cwd: projectPath, env: buildClaudeEnvironment(this.accountEnvironment) }
      )
      const telemetry = await this.runAuthSerialized(
        () =>
          new Promise<Record<string, unknown> | null>((resolve) => {
            let child: ChildProcess
            try {
              child = spawn(prepared.command, prepared.args, {
                ...(prepared.cwd ? { cwd: prepared.cwd } : {}),
                env: prepared.env,
                shell: prepared.shell,
                // Usage telemetry is a side channel; do not leave a piped
                // stderr buffer undrained while the probe waits for JSON.
                stdio: ['pipe', 'pipe', 'ignore']
              })
            } catch {
              // Spawn itself threw synchronously (e.g. EBADF when the process is
              // low on file descriptors). Report no usage rather than rejecting.
              resolve(null)
              return
            }
            let buffer = ''
            let settled = false
            const timer = setTimeout(() => finish(null), CLAUDE_USAGE_TIMEOUT_MS)
            const finish = (value: Record<string, unknown> | null): void => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              if (!child.killed) child.kill()
              resolve(value)
            }
            const consume = (line: string): void => {
              if (!line.trim()) return
              const payload = record(JSON.parse(line) as unknown)
              if (!payload) return
              if (payload['type'] !== 'control_response') return
              const response = record(payload['response'])
              if (string(response?.['request_id']) !== 'usage') return
              const inner = record(response?.['response'])
              const available =
                inner?.['rate_limits_available'] === true && record(inner['rate_limits'])
              finish({ rateLimits: available ? inner : null })
            }
            child.stdout?.on('data', (chunk: Buffer) => {
              buffer += chunk.toString()
              const lines = buffer.split(/\r?\n/u)
              buffer = lines.pop() ?? ''
              for (const line of lines) {
                try {
                  consume(line)
                } catch {
                  // Ignore malformed side-channel output.
                }
              }
            })
            child.on('error', () => finish(null))
            child.on('exit', () => {
              if (!settled) finish(null)
            })
            // `--print` waits on stdin. Context is deliberately not requested: it
            // would describe this empty process, and it can take over 12 seconds.
            child.stdin?.write(
              `${JSON.stringify({
                type: 'control_request',
                request_id: 'usage',
                request: CLAUDE_USAGE_REQUEST
              })}\n`
            )
          })
      )
      // The probe is a brand-new process with no conversation behind it.
      // The quota it reports is account-wide and therefore always valid.
      return this.mapAccountUsage(telemetry, null)
    } catch (error) {
      Logger.dev('Claude on-demand account usage refresh unavailable:', error)
      return null
    }
  }

  override dispose(): void {
    this.authProbeCache.clear()
    this.authenticatedSessions.clear()
    for (const sessionId of [...this.turnInputCloseTimers.keys()]) {
      this.cancelTurnInputClose(sessionId)
    }
    this.liveToolCalls.clear()
    for (const sessionId of this.activeUsageProbes.keys()) {
      this.finishActiveUsageProbe(sessionId)
    }
    for (const [sessionId, readiness] of this.authenticationReadiness) {
      if (!readiness.settled) readiness.resolve(false)
      this.authenticationReadiness.delete(sessionId)
    }
    this.pendingClaudeQuestions.clear()
    this.pendingClaudePermissions.clear()
    super.dispose()
  }

  /**
   * Learn from the streamed parts what this process is still holding the CLI
   * open for: its background sub-agents, and the commands it moved to the
   * background itself.
   */
  private trackLiveTurnWork(sessionId: string, events: SessionAgentEvent[] | undefined): void {
    this.trackLiveBackgroundAgents(sessionId, events)
    this.trackLiveBackgroundCommands(sessionId, events)
    this.trackLiveToolCalls(sessionId, events)
  }

  /**
   * Follow the tool calls this process started and has not finished.
   *
   * A pending tool part is the one unambiguous sign that real work is running:
   * a build or a test suite can keep the CLI silent for an hour and it is still
   * not stuck. The stuck-turn deadlines read this set before they fire.
   */
  private trackLiveToolCalls(sessionId: string, events: SessionAgentEvent[] | undefined): void {
    if (!events?.length) return
    let live = this.liveToolCalls.get(sessionId)
    for (const event of events) {
      if (event.type !== 'message.part.updated') continue
      const part = event.part
      if (part.type !== 'tool') continue
      const callId = part.callID ?? part.id
      if (part.state.status === 'pending') {
        live ??= new Set<string>()
        live.add(callId)
        this.liveToolCalls.set(sessionId, live)
        continue
      }
      if (!live) continue
      live.delete(callId)
      if (live.size === 0) this.liveToolCalls.delete(sessionId)
    }
  }

  /**
   * Follow the background sub-agents this process launched, from the part
   * updates the stream fold emits. A part leaves the registry the moment its
   * status settles, so it holds exactly the agents this process is still
   * holding the CLI open for.
   */
  private trackLiveBackgroundAgents(
    sessionId: string,
    events: SessionAgentEvent[] | undefined
  ): void {
    if (!events?.length) return
    for (const event of events) {
      if (event.type !== 'message.part.updated') continue
      const part = event.part
      if (part.type !== 'subagent') continue
      const agentKey = `sub-agent:${part.callID ?? part.id}`
      const active = part.activity.status === 'pending' || part.activity.status === 'running'
      if (!active || !part.activity.background) {
        this.backgroundWork.settle(sessionId, agentKey)
        continue
      }
      this.backgroundWork.record(sessionId, agentKey, {
        kind: 'sub-agent',
        ...(part.activity.description ? { detail: part.activity.description } : {}),
        startedAt: Date.now()
      })
    }
  }

  /**
   * Follow the commands the CLI moved out of the turn it was running.
   *
   * A backgrounded command completes the tool call that started it and is then
   * the CLI's own job: it keeps this process alive, and the completion arrives
   * as a self-injected prompt on this same stdin. Until that wake, the turn is
   * waiting rather than over, which is what the caller of `closeTurnInputIfIdle`
   * must know before it ends the pipe the wake needs.
   */
  private trackLiveBackgroundCommands(
    sessionId: string,
    events: SessionAgentEvent[] | undefined
  ): void {
    if (!events?.length) return
    for (const event of events) {
      if (event.type !== 'message.part.updated') continue
      const part = event.part
      if (part.type !== 'tool') continue
      const callId = part.callID ?? part.id
      const reported = claudeBackgroundedCommandId(part.state.output)
      const asked = part.tool === 'Bash' && part.state.input['run_in_background'] === true
      if (part.state.status === 'error') {
        // A call that could not be backgrounded at all must not leave the turn
        // waiting on a command nobody is running.
        this.backgroundWork.settle(sessionId, `background-command-call:${callId}`)
        continue
      }
      if (!reported && !asked) continue
      const command = string(part.state.input['command'])
      if (reported) {
        // The result names the CLI's handle for the command, so the call's own
        // provisional entry is the same job under a better key.
        this.backgroundWork.settle(sessionId, `background-command-call:${callId}`)
      }
      this.backgroundWork.record(
        sessionId,
        reported ? `background-command:${reported}` : `background-command-call:${callId}`,
        {
          kind: 'background-command',
          ...(command ? { detail: command } : {}),
          startedAt: Date.now()
        }
      )
    }
  }

  /**
   * Settle the commands a turn was waiting on, because it just woke for them.
   *
   * Only called for a session whose result already arrived with a command live:
   * the CLI resumes such a turn with a user message of its own, and that is the
   * one record that proves the command ended. A tool result inside the turn
   * looks the same on the wire but proves nothing, which is why the caller gates
   * on `backgroundCommandWakes`.
   */
  private settleBackgroundCommands(sessionId: string): number {
    let settled = 0
    for (const key of this.backgroundWork.keys(sessionId)) {
      if (this.backgroundWork.get(sessionId, key)?.kind !== 'background-command') continue
      if (this.backgroundWork.settle(sessionId, key)) settled += 1
    }
    return settled
  }

  /** Whether this turn is still waiting on a command the CLI backgrounded. */
  private hasLiveBackgroundCommands(sessionId: string): boolean {
    return this.backgroundWork.items(sessionId).some((item) => item.kind === 'background-command')
  }

  /**
   * Recognize the moment the CLI proves it cannot ask for anything any more.
   *
   * A tool result carrying the SDK's "permission stream closed" failure means
   * the turn's input was already gone when the CLI reached for it: no card was
   * ever shown, and the tool call the model meant to run never started. Nothing
   * can reach that pipe now, so the background work it was waiting on is settled
   * and the next result closes the turn instead of leaving the process holding a
   * wake that can never come. The failure itself stays exactly as the CLI wrote
   * it in the transcript; this only records why it happened.
   */
  private reportLostPermissionStream(
    sessionId: string,
    events: SessionAgentEvent[] | undefined
  ): void {
    if (!events?.length) return
    for (const event of events) {
      if (event.type !== 'message.part.updated') continue
      const part = event.part
      if (part.type !== 'tool' || part.state.status !== 'error') continue
      if (!claudePermissionStreamClosed(part.state.output)) continue
      const settled = this.settleBackgroundCommands(sessionId)
      this.backgroundCommandWakes.delete(sessionId)
      Logger.info('Claude Code could not ask for permission on a closed turn input', {
        sessionId,
        tool: part.tool,
        callId: part.callID ?? part.id,
        settledBackgroundCommands: settled
      })
    }
  }

  /**
   * Close every sub-agent part the exiting process can no longer report on.
   *
   * A background agent's completion arrives as a task notification on the same
   * CLI process, so once that process exits the notification can never come
   * and the part would stay "running" in the durable transcript for the rest of
   * the thread's life. Marking it settled at exit keeps the sub-agent panels
   * and the turn-completion logic from inheriting a ghost.
   */
  private settleSubagentPartsOnProcessExit(session: PersistentCliSession): void {
    this.backgroundWork.clearSession(session.id)
    this.backgroundCommandWakes.delete(session.id)
    this.liveToolCalls.delete(session.id)
    this.pendingSteerResults.delete(session.id)
    this.cancelTurnInputClose(session.id)
    for (const message of session.messages) {
      for (const part of message.parts) {
        if (part.type !== 'subagent') continue
        if (part.activity.status !== 'pending' && part.activity.status !== 'running') continue
        this.emit({
          type: 'message.part.updated',
          sessionId: session.id,
          part: { ...part, activity: { ...part.activity, status: 'completed' } }
        })
      }
    }
  }

  protected parseJsonLine(value: unknown, context: CliLineParseContext): CliLineParseResult | null {
    const entry = record(value)
    if (claudeAuthenticationResult(entry) === true) {
      this.authenticatedSessions.add(context.sessionId)
    }
    this.captureActiveUsageResponse(context.sessionId, entry)
    const type = string(entry?.['type'])
    if (type === 'rate_limit_event' && !latestAssistant(context)) {
      const limits = rateLimitWindows(entry?.['rate_limit_info'] ?? entry?.['rateLimitInfo'])
      if (limits.length > 0) this.pendingRateLimits.set(context.sessionId, limits)
    }

    const result = mapClaudeCodeRecord(value, context)
    if (result) this.trackLiveTurnWork(context.sessionId, result.events)
    if (result) this.reportLostPermissionStream(context.sessionId, result.events)
    if (type === 'user' && this.backgroundCommandWakes.has(context.sessionId)) {
      // This session's turn already yielded while a command was in the
      // background, so a user message now is the CLI resuming itself for that
      // command   and that is what proves the command ended. An agent's own
      // task notification wakes the same way but settles the agent, not the
      // command, so it is left alone.
      if (!claudeUserRecordText(entry ?? undefined).includes('<task-notification>')) {
        const settled = this.settleBackgroundCommands(context.sessionId)
        this.backgroundCommandWakes.delete(context.sessionId)
        if (settled > 0) {
          Logger.dev('Claude Code woke for a backgrounded command', {
            sessionId: context.sessionId,
            commands: settled
          })
        }
      }
    }
    if (type !== 'result') {
      // Any stdout record proves the process is doing work, so a running guard
      // is pushed out. Nothing is armed here: a turn with no result yet is not
      // lingering, and its own inactivity is the engine watchdog's business.
      if (this.turnInputHoldDeadlines.has(context.sessionId)) {
        this.scheduleTurnInputClose(context.sessionId)
      } else {
        this.cancelTurnInputClose(context.sessionId)
      }
    }
    if (type === 'result') {
      this.finishActiveUsageProbe(context.sessionId)
      // Only work this process launched still counts. Parts carried over from an
      // earlier process are stale   their notification can never arrive.
      const backgroundWork = this.backgroundWork.count(context.sessionId) > 0
      const steersOwed = this.pendingSteerResults.get(context.sessionId) ?? 0
      if (steersOwed > 0) {
        // A steer is still owed its own result, so the CLI keeps working on
        // this pipe. Keep it open, guarded by the stuck-turn deadline in case
        // the CLI folded the steer into the result it just sent.
        if (steersOwed === 1) this.pendingSteerResults.delete(context.sessionId)
        else this.pendingSteerResults.set(context.sessionId, steersOwed - 1)
        this.scheduleTurnInputClose(context.sessionId)
      } else if (backgroundWork) {
        // The process stays alive for work that reports back on this same stdin:
        // a background agent, or a command the CLI moved to the background and
        // will wake this pipe for. Arm the stuck-turn guard so a report that
        // never comes ends the turn instead of parking the thread forever, while
        // a report that is still producing records keeps re-arming it. This is
        // the branch that used to close the pipe under a wake: the commit that
        // followed a backgrounded test run found no channel to ask for approval.
        if (this.hasLiveBackgroundCommands(context.sessionId))
          this.backgroundCommandWakes.add(context.sessionId)
        this.scheduleTurnInputClose(context.sessionId)
      } else {
        this.closeTurnInputIfIdle(context.sessionId)
      }
    }
    if (!result) return null
    const assistant = result.messages?.find((message) => message.role === 'assistant')
    const pending = this.pendingRateLimits.get(context.sessionId)
    if (assistant && pending?.length) {
      assistant.rateLimits = pending
      result.events = [
        ...(result.events ?? []),
        {
          type: 'usage.updated',
          sessionId: context.sessionId,
          messageId: assistant.id,
          rateLimits: pending
        }
      ]
      this.pendingRateLimits.delete(context.sessionId)
    } else if (type === 'result') {
      this.pendingRateLimits.delete(context.sessionId)
    }
    return result
  }
}
