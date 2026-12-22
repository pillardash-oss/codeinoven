import type {
  AgentMessage,
  AgentPart,
  AgentProviderIssue,
  AgentRateLimitWindow,
  AgentTokenUsage,
  NormalizedUsage,
  ProviderCatalog,
  ProviderModel,
  SessionAgentEvent,
  ThinkingLevel,
  ThinkingPreset,
  ThreadSettings
} from '../../lib/types'
import { buildProcessEnvironmentAsync } from './cli-environment'
import { isUnrestrictedLevel } from '../../lib/permission-level'
import { normalizeAgentQuestions } from '../../lib/agent-interactions'
import { toolActionLabel } from '../../lib/tool-action-label'
import { attachmentReferences } from './attachment-reference'
import { antigravityModelSlugs, canonicalAntigravityModelId } from './antigravity-model-output'
import type {
  CliLineParseContext,
  CliLineParseResult,
  CliTurnCommand,
  PersistentCliSession,
  TitleModelCandidate
} from './persistent-cli-driver'
import { PersistentCliDriver } from './persistent-cli-driver'
import {
  QuestionRequestGoneError,
  type GenerateTitleOptions,
  type HarnessCapabilities,
  type PreparedUtilityRuntime,
  type SendPromptOptions,
  type UtilityRuntimeOverlay,
  type UtilityRuntimePreparationRequest
} from './driver.interface'
import {
  ANTIGRAVITY_MCP_CONFIG_PATH,
  ANTIGRAVITY_SESSION_HOME,
  antigravityGatewayRoutingNote,
  antigravityMcpServers,
  linkAntigravityProfile,
  readAntigravityGlobalMcpServers
} from './antigravity/antigravity-mcp-bridge'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, statSync } from 'node:fs'
import type { StorageEngine } from '../storage/storage-engine'
import { runHarnessCommand } from './harness-runtime'
import { readAntigravityAccountUsage } from '../usage/antigravity-quota'
import { holdAntigravitySelfUpdate } from './antigravity/antigravity-self-update'
import { Logger } from '../system/logger'
import { parseBrainTraceLine } from './antigravity-brain-trace'
import { presentProviderError } from '../../lib/provider-issue'

/**
 * Antigravity CLI reads its stdin and hangs when that pipe stays open without
 * EOF or a terminal. Every short-lived probe (version, model list) must spawn
 * with stdin ignored so it exits promptly in a desktop context.
 */
async function runAgy(
  args: string[],
  timeoutMs: number,
  accountEnvironment: NodeJS.ProcessEnv = {}
): Promise<{ succeeded: boolean; stdout: string; stderr: string }> {
  try {
    const environment = await buildProcessEnvironmentAsync({
      ...process.env,
      ...accountEnvironment
    })
    await holdAntigravitySelfUpdate(environment)
    const result = await runHarnessCommand('agy', args, {
      env: environment,
      timeoutMs
    })
    return { succeeded: true, ...result }
  } catch (error) {
    return {
      succeeded: false,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error)
    }
  }
}

const AGY_PROBE_TIMEOUT_MS = 15_000

type AntigravityEffort = 'low' | 'medium' | 'high' | 'xhigh'

/** Selectable reasoning effort baked into an Antigravity model slug. */
const EFFORT_SUFFIX = /-(low|medium|high|xhigh)$/iu

const EFFORT_ORDER: AntigravityEffort[] = ['low', 'medium', 'high', 'xhigh']

const EFFORT_PRESETS: Record<AntigravityEffort, ThinkingPreset> = {
  low: { id: 'low', label: 'Low', description: 'Low reasoning effort' },
  medium: { id: 'medium', label: 'Medium', description: 'Moderate reasoning effort' },
  high: { id: 'high', label: 'High', description: 'High reasoning effort' },
  xhigh: {
    id: 'xhigh',
    label: 'Extra high',
    description: 'Extra-high reasoning effort'
  }
}

/** Collapse a requested thinking level onto one of Antigravity's effort suffixes. */
function antigravityEffort(level: ThinkingLevel | undefined): AntigravityEffort {
  switch (level) {
    case 'medium':
      return 'medium'
    case 'high':
      return 'high'
    case 'xhigh':
    case 'max':
    case 'ultra':
      return 'xhigh'
    case 'minimal':
    case 'low':
    default:
      return 'low'
  }
}

/** Provider id under which every Antigravity-cloud model is catalogued. */
const ANTIGRAVITY_PROVIDER_ID = 'google'

/** Brain-transcript tail cadence for the current turn's thinking backfill. */
const ANTIGRAVITY_BRAIN_POLL_MS = 800
/** How long the tailer keeps looking for the brain transcript before giving up. */
const ANTIGRAVITY_BRAIN_FIND_TIMEOUT_MS = 60_000
/** How long after process exit the tailer keeps catching final flushes. */
const ANTIGRAVITY_BRAIN_TAIL_GRACE_MS = 4_000
/**
 * Root of Antigravity's per-conversation "brain" directories under the account
 * home. agy persists the per-step thinking trace it strips from headless
 * streams there: `brain/<conversation_id>/.system_generated/logs/transcript.jsonl`.
 * Managed containers override HOME, so the brain root follows the same home
 * or isolated accounts would share one transcript directory.
 */
function accountHome(environment: NodeJS.ProcessEnv = {}): string {
  return environment['HOME'] ?? environment['USERPROFILE'] ?? homedir()
}

function brainTranscriptRoot(environment: NodeJS.ProcessEnv = {}): string {
  return brainRootOverride ?? join(accountHome(environment), '.gemini', 'antigravity-cli', 'brain')
}

function brainTranscriptPath(conversationId: string, environment: NodeJS.ProcessEnv = {}): string {
  return join(
    brainTranscriptRoot(environment),
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  )
}

/**
 * Current transcript size, used to skip a resumed conversation's history. The
 * transcript is append-only across turns of a conversation, so a resumed turn
 * must start reading at the end of the bytes that predate it rather than
 * replaying every earlier turn's thinking into the new message.
 */
function brainTranscriptSize(conversationId: string, environment: NodeJS.ProcessEnv = {}): number {
  try {
    return statSync(brainTranscriptPath(conversationId, environment)).size
  } catch {
    return 0
  }
}

/**
 * Test seam: overrides the brain root for the process. Production code never
 * calls this; tests point it at a temp directory to exercise the tailer.
 */
export function setAntigravityBrainRootForTests(root: string | undefined): void {
  brainRootOverride = root
}

let brainRootOverride: string | undefined

/** Incremental-tail state for one turn's brain transcript. */
interface AntigravityBrainTraceWatcher {
  turnState: AntigravityTurnState
  session: PersistentCliSession
  projectPath: string
  conversationId: string
  /** Byte offset of the next unread transcript byte. */
  offset: number
  /** Partial trailing line carried between polls. */
  pending: string
  /** Wall-clock deadline after which an undiscoverable transcript gives up. */
  giveUpAfter: number
  timer: ReturnType<typeof setInterval> | null
  stopTimer: ReturnType<typeof setTimeout> | null
  stopping: boolean
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function numberProperty(value: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const resolved = numberValue(value[key])
    if (resolved !== undefined) return resolved
  }
  return undefined
}

function stringProperty(value: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const resolved = stringValue(value[key])
    if (resolved !== undefined) return resolved
  }
  return undefined
}

function epochMilliseconds(value: unknown): number | undefined {
  const numeric = numberValue(value)
  if (numeric !== undefined) return numeric < 1_000_000_000_000 ? numeric * 1_000 : numeric
  const text = stringValue(value)
  if (!text) return undefined
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : undefined
}

function retryAtFromError(error: string, now = Date.now()): number | undefined {
  const duration = error.match(/resets?\s+in\s+(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/iu)
  if (!duration) return undefined
  const days = Number(duration[1] ?? 0)
  const hours = Number(duration[2] ?? 0)
  const minutes = Number(duration[3] ?? 0)
  const seconds = Number(duration[4] ?? 0)
  const delayMs = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000
  return delayMs > 0 ? now + delayMs : undefined
}

function antigravityIssue(error: string): AgentProviderIssue {
  const normalized = error.toLowerCase()
  const retryAt = retryAtFromError(error)
  const quota = normalized.includes('quota') || normalized.includes('limit')
  const authentication = normalized.includes('auth') || normalized.includes('sign in')
  return {
    kind: quota ? 'quota' : authentication ? 'authentication' : 'unknown',
    message: presentProviderError(error).message,
    rawError: error,
    harnessId: 'antigravity',
    retryable: quota || retryAt !== undefined,
    ...(retryAt === undefined ? {} : { retryAt })
  }
}

/** Turn a model slug into a friendly display name. */
function prettyModelName(id: string): string {
  const thinking = id.endsWith('-thinking')
  const core = thinking ? id.slice(0, -'-thinking'.length) : id
  const base = core
    .split('-')
    .filter(Boolean)
    .map((token) => {
      const upper = token.toUpperCase()
      if (upper === 'GPT' || upper === 'OSS') return upper
      return token.charAt(0).toUpperCase() + token.slice(1)
    })
    .join(' ')
  return thinking ? `${base} (Thinking)` : base
}

interface ParsedAntigravityCatalog {
  catalogs: ProviderCatalog[]
  variants: Map<string, Map<AntigravityEffort, string>>
}

/** Collapse effort-suffixed slugs into one model with dedicated thinking presets. */
function parseAntigravityModels(output: string): ParsedAntigravityCatalog {
  const slugs = antigravityModelSlugs(output)
  const variants = new Map<string, Map<AntigravityEffort, string>>()
  const standalone = new Set<string>()
  for (const slug of slugs) {
    if (!/^[a-z0-9][a-z0-9.-]*$/iu.test(slug)) continue
    const suffix = slug.match(EFFORT_SUFFIX)
    if (!suffix) {
      standalone.add(slug)
      continue
    }
    const modelId = slug.slice(0, -suffix[0].length)
    const effort = suffix[1].toLowerCase() as AntigravityEffort
    const modelVariants = variants.get(modelId) ?? new Map<AntigravityEffort, string>()
    modelVariants.set(effort, slug)
    variants.set(modelId, modelVariants)
  }

  const models: ProviderModel[] = []
  for (const [modelId, modelVariants] of variants) {
    models.push({
      id: modelId,
      providerId: ANTIGRAVITY_PROVIDER_ID,
      name: prettyModelName(modelId),
      reasoning: true,
      thinkingPresets: EFFORT_ORDER.filter((effort) => modelVariants.has(effort)).map(
        (effort) => EFFORT_PRESETS[effort]
      ),
      attachment: true,
      toolcall: true
    })
  }
  for (const modelId of standalone) {
    models.push({
      id: modelId,
      providerId: ANTIGRAVITY_PROVIDER_ID,
      name: prettyModelName(modelId),
      reasoning: modelId.endsWith('-thinking'),
      attachment: true,
      toolcall: true
    })
  }
  if (models.length === 0) return { catalogs: [], variants }
  return {
    catalogs: [
      {
        id: ANTIGRAVITY_PROVIDER_ID,
        name: 'Google',
        harnessId: 'antigravity',
        models
      }
    ],
    variants
  }
}

/** Map Antigravity accounting into the canonical normalized contract and display aggregates. */
export function mapAntigravityUsage(value: unknown): {
  aggregateTokens: AgentTokenUsage | undefined
  normalizedUsage: NormalizedUsage | undefined
} {
  const usage = record(value)
  if (!usage) return { aggregateTokens: undefined, normalizedUsage: undefined }
  const input = numberProperty(usage, 'input_tokens', 'inputTokens')
  const output = numberProperty(usage, 'output_tokens', 'outputTokens')
  const reasoning = numberProperty(usage, 'thinking_tokens', 'thinkingTokens')
  const cachedInput = numberProperty(usage, 'cache_read_tokens', 'cacheReadTokens')
  const cacheWrite = numberProperty(usage, 'cache_write_tokens', 'cacheWriteTokens')
  const rawTotal = numberProperty(usage, 'total_tokens', 'totalTokens')
  const reported =
    input !== undefined ||
    output !== undefined ||
    reasoning !== undefined ||
    cachedInput !== undefined ||
    cacheWrite !== undefined ||
    rawTotal !== undefined
  if (!reported) return { aggregateTokens: undefined, normalizedUsage: undefined }
  // Antigravity is ASSUMED to report thinking as a subset of output (Gemini
  // reports thoughts separately from output in some APIs, so this is an
  // assumption about the CLI payload, not a verified provider guarantee), cache
  // reads as a subset of input, and its total as covering every category, so
  // the provider total's categories overlap when one is reported. A synthesized
  // input+output total would hide cache or reasoning usage, so no comparable
  // total is fabricated and the semantics are declared explicitly:
  // `categories_may_overlap` when the provider reports a total and
  // `unavailable` when it does not. Because the reported input already contains
  // cached reads, uncached input is the remainder after subtracting them,
  // clamped at zero so an inconsistent cache>input payload never produces a
  // negative normalized category.
  const normalizedUsage: NormalizedUsage = {
    uncachedInput: input === undefined ? null : Math.max(0, input - (cachedInput ?? 0)),
    cachedInput: cachedInput ?? null,
    cacheWrite: cacheWrite ?? null,
    output: output ?? null,
    reasoning: reasoning ?? null,
    rawProviderUsage: { ...usage },
    rawTotal: rawTotal ?? null,
    totalSemantics: rawTotal === undefined ? 'unavailable' : 'categories_may_overlap'
  }
  const aggregateTokens: AgentTokenUsage | undefined =
    rawTotal === undefined
      ? undefined
      : {
          input: input ?? 0,
          output: output ?? 0,
          reasoning: reasoning ?? 0,
          cacheRead: cachedInput ?? 0,
          cacheWrite: cacheWrite ?? 0,
          total: rawTotal
        }
  return { aggregateTokens, normalizedUsage }
}

/** Normalize quota maps used by Antigravity's API and status-line payload. */
function mapAntigravityRateLimits(value: unknown): AgentRateLimitWindow[] {
  const root = record(value)
  if (!root) return []
  const directQuota = record(root['quota'])
  const modelMap = record(root['models'])
  const entries = directQuota
    ? Object.entries(directQuota)
    : modelMap
      ? Object.entries(modelMap).map(([id, model]) => {
          const modelRecord = record(model)
          return [id, modelRecord?.['quotaInfo'] ?? modelRecord?.['quota_info']] as const
        })
      : []
  return entries.flatMap(([id, rawQuota]) => {
    const quota = record(rawQuota)
    if (!quota) return []
    const remainingFraction = numberProperty(quota, 'remaining_fraction', 'remainingFraction')
    const resetsAt = epochMilliseconds(quota['reset_time'] ?? quota['resetTime'])
    if (remainingFraction === undefined && resetsAt === undefined) return []
    return [
      {
        id,
        label: id
          .split('-')
          .filter(Boolean)
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join(' '),
        ...(remainingFraction === undefined
          ? {}
          : { usedPercent: Math.max(0, Math.min(100, (1 - remainingFraction) * 100)) }),
        ...(resetsAt === undefined ? {} : { resetsAt })
      }
    ]
  })
}

/** Turn-scoped state correlating the streamed steps of one assistant message. */
interface AntigravityTurnState {
  /** agy conversation id, latched from the stream or the resumed conversation. */
  conversationId: string | undefined
  /** Whether any `agent_response` `text_delta` was streamed during this turn. */
  streamedTextDelta: boolean
  /** Thinking text per streamed step already merged from the brain transcript. */
  brainThinking: Map<number, string>
  /**
   * Lowest step index this turn's stream reported. agy numbers steps per
   * conversation, so a resumed turn starts above every previous turn's index;
   * brain entries below this floor belong to an earlier turn and must never be
   * merged into this turn's message.
   */
  firstStepIndex: number | undefined
  /**
   * The error agy reported for this conversation's previous turn, when known.
   *
   * agy's final `result` record reports the CONVERSATION's last recorded error
   * rather than the outcome of the run that just finished, so a conversation
   * whose earlier turn failed keeps returning `status: "ERROR"` with that same
   * text on every later turn - including runs that produced a complete
   * response. Seeding the previous verdict per conversation is what lets a
   * repeat be recognized as the echo it is.
   */
  previousError: string | undefined
  /** The error this turn's own `result` record carried, before echo handling. */
  resultError: string | undefined
  /** True once this turn's `result` record has been consumed. */
  resultSeen: boolean
  turnIndex: number
  messageId: string
  createdAt: number
  text: string
  parts: AgentPart[]
  /** True once any assistant part has been emitted (message exists on disk). */
  started: boolean
  /** Latest normalized usage metadata reported for this turn, when any. */
  normalizedUsage?: NormalizedUsage
  /** Wall-clock anchor for the reconstructed step timeline (first stream event). */
  timelineAnchor: number
  /** Cumulative reported step durations, advancing in agy's step order. */
  elapsedMs: number
  /** Question-step calls already promoted from the brain transcript. */
  promotedQuestions: Set<number>
  /** Interaction request ids promoted from the brain transcript. */
  questionRequestIds: Set<string>
  /** Set when the driver deliberately stops agy at a question boundary. */
  expectsProcessStop: boolean
}

function antigravityMessage(state: AntigravityTurnState): AgentMessage {
  return {
    id: state.messageId,
    role: 'assistant',
    parts: [...state.parts],
    createdAt: state.createdAt,
    harnessId: 'antigravity',
    ...(state.normalizedUsage ? { normalizedUsage: state.normalizedUsage } : {})
  }
}

/**
 * A textless, timed reasoning part. Antigravity strips thought summaries from
 * headless streams, so the duration is the only observable trace of a thinking
 * phase; the block renders as a timed "Thinking" entry with no expandable text.
 */
function reasoningPart(
  state: AntigravityTurnState,
  stepIndex: number | undefined,
  start: number,
  end: number
): Extract<AgentPart, { type: 'reasoning' }> {
  return {
    type: 'reasoning',
    id: `${state.messageId}:thinking:${stepIndex ?? state.parts.length}`,
    messageID: state.messageId,
    // agy persists a step's thinking to its brain transcript while the model
    // step settles, which is routinely before the CLI streams that step's
    // `step_update`. The brain tail can therefore have already filled this
    // step's text; a streamed timed part must carry that text forward instead
    // of clobbering it with an empty string, because the dedupe map will not
    // re-apply a brain entry it has already merged.
    text: stepIndex === undefined ? '' : (state.brainThinking.get(stepIndex) ?? ''),
    time: { start, end }
  }
}

function upsertPart(state: AntigravityTurnState, part: AgentPart): void {
  const index = state.parts.findIndex((candidate) => candidate.id === part.id)
  if (index === -1) state.parts.push(part)
  else state.parts[index] = part
  if (!state.started) state.createdAt = Date.now()
  state.started = true
}

function textPart(state: AntigravityTurnState): Extract<AgentPart, { type: 'text' }> {
  return {
    type: 'text',
    id: `${state.messageId}:text`,
    messageID: state.messageId,
    text: state.text
  }
}

/**
 * Merge brain-transcript thinking text into the turn's reasoning part for a
 * step. Reuses the timed reasoning part's id scheme so the streamed timed
 * entry and the brain-backed text entry are one card: when the stream already
 * emitted the part (thinking tokens without text) its timing is preserved and
 * only the text is filled; when the stream produced no part for the step, one
 * is created positioned at the end of the reconstructed step timeline.
 * Returns the part only when the merge changed something, so replays of
 * already-applied brain entries emit nothing.
 */
function brainQuestionPart(
  state: AntigravityTurnState,
  stepIndex: number,
  tool: string,
  input: Record<string, unknown>
): Extract<AgentPart, { type: 'tool' }> {
  const callId = `${state.messageId}:tool:${stepIndex}`
  return {
    type: 'tool',
    id: callId,
    messageID: state.messageId,
    callID: callId,
    tool,
    actionLabel: toolActionLabel({ tool, input }) ?? 'Asked a question',
    // The headless CLI auto-answers its own ask_question, so the question card
    // carries the interaction; this trace row settles as soon as it is shown.
    state: { status: 'completed', input }
  }
}

function mergeBrainThinking(
  state: AntigravityTurnState,
  stepIndex: number,
  thinking: string
): Extract<AgentPart, { type: 'reasoning' }> | null {
  const known = state.brainThinking.get(stepIndex)
  if (known === thinking) return null
  state.brainThinking.set(stepIndex, thinking)
  const id = `${state.messageId}:thinking:${stepIndex}`
  const existing = state.parts.find(
    (candidate): candidate is Extract<AgentPart, { type: 'reasoning' }> =>
      candidate.id === id && candidate.type === 'reasoning'
  )
  if (existing) return { ...existing, text: thinking }
  // No streamed part exists for this step (no thinking tokens were reported
  // or the stream missed it). Anchor the card to the reconstructed timeline:
  // it ends at the cumulative elapsed time and starts one tick earlier, which
  // keeps the working trace ordered without pretending to know the real span.
  const end = state.timelineAnchor + state.elapsedMs
  return {
    type: 'reasoning',
    id,
    messageID: state.messageId,
    text: thinking,
    time: { start: end, end }
  }
}

function usageEvent(
  state: AntigravityTurnState,
  rawUsage: unknown,
  sessionId: string
): SessionAgentEvent | null {
  if (!state.started) return null
  const mapped = mapAntigravityUsage(rawUsage)
  if (mapped.normalizedUsage) state.normalizedUsage = mapped.normalizedUsage
  if (!mapped.aggregateTokens && !mapped.normalizedUsage) return null
  return {
    type: 'usage.updated',
    sessionId,
    messageId: state.messageId,
    ...(mapped.aggregateTokens ? { tokens: mapped.aggregateTokens } : {}),
    ...(mapped.normalizedUsage ? { normalizedUsage: mapped.normalizedUsage } : {})
  }
}

/**
 * Map one documented `agy --output-format stream-json` record into CodeInOven's
 * stable shapes. The stream is `init` → `step_update`* → `result`.
 *
 * Keeping this boundary pure makes provider upgrades testable without spawning
 * the CLI.
 */
export function mapAntigravityRecord(
  value: unknown,
  context: CliLineParseContext,
  state: AntigravityTurnState
): CliLineParseResult | null {
  const entry = record(value)
  if (!entry) return null
  // The step timeline is reconstructed from per-step `duration_seconds`, so it
  // must be anchored to the wall clock when the very first event arrives.
  if (state.timelineAnchor === 0) state.timelineAnchor = Date.now()
  const eventType = stringValue(entry['event'])
  const conversationId = stringValue(entry['conversation_id'])
  if (conversationId) state.conversationId = conversationId
  const base: CliLineParseResult = conversationId ? { nativeSessionId: conversationId } : {}

  if (eventType === 'result') {
    const result = record(entry['result'])
    if (!result) return base
    const status = stringValue(result['status']) ?? 'ERROR'
    const response = stringValue(result['response'])
    const rawError =
      status === 'SUCCESS'
        ? undefined
        : (stringValue(result['error']) ??
          stringProperty(record(result['error']) ?? {}, 'message', 'detail') ??
          `Antigravity run ${status.toLowerCase()}`)
    if (response && !state.streamedTextDelta) {
      state.text = response
      upsertPart(state, textPart(state))
    }
    state.resultSeen = true
    // Stopping the process on purpose at a question or steering boundary makes
    // agy flush a result with an `interrupted` error. That stop is ours, not a
    // failed turn, so it must not surface as an Agent output error or be
    // remembered as the conversation's last error.
    const deliberateStop = state.expectsProcessStop
    state.resultError = deliberateStop ? undefined : rawError
    let error = deliberateStop ? undefined : rawError
    // agy's `result` carries the conversation's last recorded error, not this
    // run's outcome. A run that produced its response has not failed, so an
    // error that merely repeats the previous turn's verdict is an echo of it
    // and must not mark a finished turn as failed.
    if (error && error === state.previousError && response?.trim()) {
      Logger.dev('Antigravity dropped a stale conversation error echoed by agy:', error)
      error = undefined
    }
    const events: SessionAgentEvent[] = []
    if (state.started) {
      const terminalToolError = [...state.parts]
        .reverse()
        .find((part) => part.type === 'tool' && part.state.status === 'error')
      if (!error && !response && terminalToolError?.type === 'tool') {
        error = terminalToolError.state.error ?? 'Antigravity stopped after a tool failed'
      }
      const text = state.parts.find((part) => part.type === 'text')
      if (text) {
        events.push({
          type: 'message.part.updated',
          sessionId: context.sessionId,
          part: textPart(state)
        })
      }
      const mappedUsage = mapAntigravityUsage(result['usage'])
      const usage = mappedUsage.aggregateTokens
      if (mappedUsage.normalizedUsage) state.normalizedUsage = mappedUsage.normalizedUsage
      const structuredRateLimits = mapAntigravityRateLimits(result)
      const issue = error ? antigravityIssue(error) : undefined
      // Only provider-reported windows reach the battery. A quota error with no
      // structured quota telemetry drives the retry card from its `issue`; it
      // must never invent a fabricated 100%-used window that has no provider
      // reset time.
      const rateLimits = structuredRateLimits
      if (usage || rateLimits.length > 0) {
        events.push({
          type: 'usage.updated',
          sessionId: context.sessionId,
          messageId: state.messageId,
          ...(usage ? { tokens: usage } : {}),
          ...(mappedUsage.normalizedUsage ? { normalizedUsage: mappedUsage.normalizedUsage } : {}),
          ...(rateLimits.length > 0 ? { rateLimits } : {})
        })
      }
      events.push({
        type: 'message.completed',
        sessionId: context.sessionId,
        messageId: state.messageId,
        ...(usage ? { tokens: usage } : {}),
        ...(mappedUsage.normalizedUsage ? { normalizedUsage: mappedUsage.normalizedUsage } : {}),
        ...(rateLimits.length > 0 ? { rateLimits } : {}),
        ...(error ? { error } : {}),
        ...(issue ? { issue } : {})
      })
      return { ...base, messages: [antigravityMessage(state)], events }
    }
    if (error) {
      events.push({
        type: 'session.error',
        sessionId: context.sessionId,
        error,
        issue: antigravityIssue(error)
      })
    }
    return { ...base, events }
  }

  if (eventType !== 'step_update') return base

  const step = record(entry['step_update'])
  if (!step) return base
  const stepType = stringValue(step['step_type'])
  const terminal = step['state'] === 'DONE' || step['state'] === 'ERROR'
  const stepIndex = numberValue(step['step_index'])
  if (
    stepIndex !== undefined &&
    (state.firstStepIndex === undefined || stepIndex < state.firstStepIndex)
  ) {
    state.firstStepIndex = stepIndex
  }
  const stepUsage = usageEvent(state, step['usage'], context.sessionId)
  // Each DONE/ERROR step reports the wall-clock time that step alone consumed.
  // Accumulating them in arrival order reconstructs a per-step timeline so
  // thinking phases can carry an honest start/end even though agy emits no
  // timestamps.
  const durationMs = (numberValue(step['duration_seconds']) ?? 0) * 1000
  const stepStart = state.timelineAnchor + state.elapsedMs
  if (terminal) state.elapsedMs += durationMs

  if (stepType === 'agent_response') {
    const delta = stringValue(step['text_delta'])
    if (!delta) {
      // Antigravity strips thought summaries from headless streams: the
      // concatenated `text_delta` stream always equals the final `response`,
      // even when the step consumed hundreds of thinking tokens. A completed
      // agent_response step that carries thinking tokens but no text is the
      // only stream-level trace of inter-tool reasoning, so surface it as a
      // timed reasoning part; the working trace renders it as a Thinking entry.
      const thinkingTokens =
        numberProperty(record(step['usage']) ?? {}, 'thinking_tokens', 'thinkingTokens') ?? 0
      if (terminal && thinkingTokens > 0 && durationMs > 0) {
        const part = reasoningPart(state, stepIndex, stepStart, stepStart + durationMs)
        upsertPart(state, part)
        return {
          ...base,
          messages: [antigravityMessage(state)],
          events: [
            { type: 'message.part.updated', sessionId: context.sessionId, part },
            ...(stepUsage ? [stepUsage] : [])
          ]
        }
      }
      return { ...base, events: stepUsage ? [stepUsage] : [] }
    }
    state.streamedTextDelta = true
    state.text += delta
    upsertPart(state, textPart(state))
    const events: SessionAgentEvent[] = [
      { type: 'message.part.updated', sessionId: context.sessionId, part: textPart(state) }
    ]
    if (stepUsage) events.push(stepUsage)
    return { ...base, messages: [antigravityMessage(state)], events }
  }

  if (stepType === 'tool') {
    const toolInfo = record(step['tool_info'])
    const toolName = stringValue(toolInfo?.['name']) ?? stringValue(step['tool_name']) ?? 'tool'
    const callId = `${state.messageId}:tool:${stepIndex ?? state.parts.length}`
    const errorValue = toolInfo?.['error']
    const errorRecord = record(errorValue)
    const error =
      stringValue(errorRecord?.['message']) ??
      (typeof errorValue === 'string' ? errorValue : undefined)
    const output = stringValue(toolInfo?.['output'])
    const input = record(toolInfo?.['parameters']) ?? {}
    const actionLabel = toolActionLabel({
      tool: toolName,
      input,
      output,
      // Antigravity sends no title and no action summary: the prose the model
      // streamed before this step is the only statement of intent it makes, and
      // it is cleared below, so it is read here or lost.
      narration: state.text
    })
    const part: AgentPart = {
      type: 'tool',
      id: callId,
      messageID: state.messageId,
      callID: callId,
      tool: toolName,
      ...(actionLabel ? { actionLabel } : {}),
      state: {
        status: error ? 'error' : terminal ? 'completed' : 'running',
        input,
        ...(output ? { output } : {}),
        ...(error ? { error } : {})
      }
    }
    const events: SessionAgentEvent[] = []
    if (state.text) {
      // Any text streamed before a tool call is intermediate step narration;
      // clear it so the final text part only holds the answer after the last tool.
      state.text = ''
      const clearedText = textPart(state)
      upsertPart(state, clearedText)
      events.push({ type: 'message.part.updated', sessionId: context.sessionId, part: clearedText })
    }
    upsertPart(state, part)
    events.push({ type: 'message.part.updated', sessionId: context.sessionId, part })
    if (stepUsage) events.push(stepUsage)
    return { ...base, messages: [antigravityMessage(state)], events }
  }

  if (stepType === 'subagent') {
    const info = record(step['subagent_info'])
    const subagents = Array.isArray(info?.['subagents']) ? info['subagents'] : []
    const events: SessionAgentEvent[] = []
    subagents.forEach((raw, index) => {
      const subagent = record(raw)
      if (!subagent) return
      const agent = stringValue(subagent['type_name']) ?? 'subagent'
      const part: AgentPart = {
        type: 'subagent',
        id: `${state.messageId}:subagent:${index}`,
        messageID: state.messageId,
        activity: {
          status: terminal ? 'completed' : 'running',
          agent,
          description: stringValue(subagent['role']) ?? agent,
          prompt: stringValue(subagent['initial_prompt']),
          childSessionId: stringValue(subagent['conversation_id']),
          background: false
        }
      }
      upsertPart(state, part)
      events.push({ type: 'message.part.updated', sessionId: context.sessionId, part })
    })
    if (events.length === 0) return { ...base, events: stepUsage ? [stepUsage] : [] }
    if (stepUsage) events.push(stepUsage)
    return { ...base, messages: [antigravityMessage(state)], events }
  }

  return { ...base, events: stepUsage ? [stepUsage] : [] }
}

/** Process-per-turn bridge for Antigravity CLI's `-p --output-format stream-json`. */
export class AntigravityDriver extends PersistentCliDriver {
  readonly id = 'antigravity'
  readonly name = 'Antigravity'
  readonly capabilities: HarnessCapabilities = {
    runtimeTopology: { kind: 'turn_process', scope: 'session' },
    streaming: true,
    steering: true,
    nativeResume: true,
    messageHistory: 'mirrored',
    interactivePermissions: false,
    attachments: true,
    commands: false,
    providerCatalog: true,
    sessionStatus: false,
    contextUsage: true,
    compaction: true,
    subagents: true,
    nativeUtilities: ['web_search', 'web_fetch']
  }

  private turnStates = new Map<string, AntigravityTurnState>()
  private continuationOptions = new Map<string, SendPromptOptions>()
  private hiddenContinuationSessions = new Set<string>()
  /**
   * The last error agy reported per conversation. agy's `result` reports the
   * conversation's last recorded error rather than the run's own outcome, so
   * remembering it is the only way to tell a fresh failure from a replay of the
   * previous turn's one.
   */
  private conversationErrors = new Map<string, string>()
  private brainTraceWatchers = new Map<string, AntigravityBrainTraceWatcher>()
  private modelVariants = new Map<string, Map<AntigravityEffort, string>>()
  private modelVariantsAttempted = false

  constructor(
    storage: StorageEngine,
    private readonly accountEnvironment: NodeJS.ProcessEnv = {}
  ) {
    super(storage)
  }

  /**
   * The HOME `agy` itself runs under, before this turn's MCP overlay. A managed
   * account is already a HOME container, so the overlay has to inherit from the
   * account's home rather than from the process environment.
   */
  private antigravityHome(): string {
    return this.accountEnvironment['HOME'] ?? process.env['HOME'] ?? homedir()
  }

  /**
   * Antigravity takes MCP servers from one global file and has no per-launch
   * override, so a turn gets its own HOME whose `mcp_config.json` carries this
   * turn's servers plus whatever the user already configured.
   */
  async prepareUtilityRuntime(
    request: UtilityRuntimePreparationRequest
  ): Promise<UtilityRuntimeOverlay> {
    const { servers, gatewayKey } = antigravityMcpServers(request.resolvedUtilities)
    if (Object.keys(servers).length === 0) return {}
    const inherited = await readAntigravityGlobalMcpServers(this.antigravityHome())
    return {
      env: { HOME: `{{runtime-directory}}/config/${ANTIGRAVITY_SESSION_HOME}` },
      configFiles: [
        {
          id: 'antigravity-mcp',
          relativePath: ANTIGRAVITY_MCP_CONFIG_PATH,
          content: `${JSON.stringify({ mcpServers: { ...inherited, ...servers } }, null, 2)}\n`
        }
      ],
      ...(gatewayKey ? { instructions: antigravityGatewayRoutingNote(gatewayKey) } : {})
    }
  }

  /**
   * Link the CLI profile into the turn's HOME once the runtime directory exists.
   * The profile carries authentication, conversations and brain transcripts, so
   * linking it keeps native resume working while the overlay owns only the MCP
   * config.
   */
  async applyPreparedUtilityRuntime(
    projectPath: string,
    runtime: PreparedUtilityRuntime | null,
    sessionId: string
  ): Promise<void> {
    await super.applyPreparedUtilityRuntime(projectPath, runtime, sessionId)
    if (!runtime) return
    const sessionHome = runtime.env['HOME']
    if (!sessionHome) return
    await linkAntigravityProfile(
      this.resolveRuntimePlaceholders(sessionHome, runtime),
      this.antigravityHome(),
      homedir()
    )
  }

  protected async ensureCliReady(): Promise<void> {
    const result = await runAgy(['--version'], AGY_PROBE_TIMEOUT_MS, this.accountEnvironment)
    if (!result.succeeded) {
      const detail = result.stderr.trim() || result.stdout.trim() || 'unknown error'
      throw new Error(`Antigravity CLI is unavailable: ${detail}`)
    }
  }

  async listProviders(): Promise<ProviderCatalog[]> {
    const result = await runAgy(['models'], AGY_PROBE_TIMEOUT_MS, this.accountEnvironment)
    if (!result.succeeded) return []
    const parsed = parseAntigravityModels(result.stdout)
    this.modelVariants = parsed.variants
    return parsed.catalogs
  }

  /**
   * Antigravity's plan quota is not readable from `agy` itself: the CLI has no
   * usage command, and its streamed turn payload only carries quota when a turn
   * happens to report one. So an on-demand read goes to Google Cloud Code with
   * the account's own OAuth token and works with the CLI idle and with no
   * OpenUsage companion app installed.
   */
  async readAccountUsage(): Promise<{ rateLimits: AgentRateLimitWindow[] } | null> {
    return readAntigravityAccountUsage(this.accountEnvironment)
  }

  /** Cheapest available catalog model, shared by title and summary runs. */
  private async cheapestCandidate(): Promise<TitleModelCandidate[]> {
    const catalogs = await this.listProviders()
    const models = catalogs.flatMap((catalog) => catalog.models)
    const preferred = ['gemini-helium', 'gemini-3.8-flash', 'gemini-4-hydrogen']
      .map((modelId) => models.find((model) => model.id === modelId))
      .find((model) => model !== undefined)
    const cheapest = preferred ?? models[0]
    return cheapest ? [{ providerId: cheapest.providerId, modelId: cheapest.id }] : []
  }

  /**
   * Compact a conversation by running agy's `/compact` slash command as a
   * regular print-mode turn. Print mode expands slash commands unless
   * `--disable-slash-commands` is passed, so the command executes against the
   * resumed conversation and whatever agy streams back flows through the normal
   * turn machinery. NOTE: verified against `agy --help` (the flag exists to
   * disable expansion, so expansion is the default) but not yet exercised
   * end-to-end   the account quota was exhausted at implementation time; if agy
   * ever refuses the command headlessly the turn fails visibly and the session
   * stays usable.
   */
  async compactSession(
    projectPath: string,
    sessionId: string,
    settings: ThreadSettings
  ): Promise<void> {
    const session = await this.requireSession(projectPath, sessionId)
    if (!session.nativeSessionId) {
      throw new Error('No Antigravity conversation is available to compact yet')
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

  async generateTitle(projectPath: string, options: GenerateTitleOptions): Promise<string | null> {
    return this.generateTitleWithCandidates(
      projectPath,
      options,
      options.candidates ?? (await this.cheapestCandidate())
    )
  }

  /** Cheapest candidates for any auxiliary one-shot run. */
  protected override async cheapCandidateModels(): Promise<TitleModelCandidate[]> {
    return this.cheapestCandidate()
  }

  private resolveModelId(modelId: string, thinkingLevel: ThinkingLevel | undefined): string {
    // Prefer the exact id the catalog exposed, and only fall back to a renamed
    // alias when the harness no longer lists the old slug but does list its
    // replacement. That keeps an old catalog fixture working while repairing a
    // persisted selection after a server-side rename.
    const alias = canonicalAntigravityModelId(modelId)
    const canonicalId = this.modelVariants.has(modelId) ? modelId : alias
    const variants = this.modelVariants.get(canonicalId)
    if (!variants || variants.size === 0) return modelId
    const requested = antigravityEffort(thinkingLevel)
    const exact = variants.get(requested)
    if (exact) return exact
    const requestedIndex = EFFORT_ORDER.indexOf(requested)
    const closest = [...variants.entries()].sort((left, right) => {
      const leftDistance = Math.abs(EFFORT_ORDER.indexOf(left[0]) - requestedIndex)
      const rightDistance = Math.abs(EFFORT_ORDER.indexOf(right[0]) - requestedIndex)
      return (
        leftDistance - rightDistance ||
        EFFORT_ORDER.indexOf(left[0]) - EFFORT_ORDER.indexOf(right[0])
      )
    })[0]
    return closest?.[1] ?? modelId
  }

  /**
   * The error agy last reported for this conversation, used to recognize the
   * echo: agy's `result` reports the conversation's last recorded error rather
   * than the run's own outcome. The live map is authoritative within an app
   * session; the session transcript is the fallback that survives a restart,
   * because the echo persists for the whole life of the conversation.
   */
  private previousConversationError(session: PersistentCliSession): string | undefined {
    const remembered = session.nativeSessionId
      ? this.conversationErrors.get(session.nativeSessionId)
      : undefined
    if (remembered) return remembered
    return [...session.messages]
      .reverse()
      .find((message) => message.role === 'assistant' && message.error)?.error
  }

  /**
   * Populate the effort-variant map on first use so bare effort model ids
   * (`gemini-3.6-flash`) resolve to an effort-suffixed slug before being sent
   * to agy. Discovery may serve the catalog from the persisted snapshot without
   * ever running `listProviders` on this instance, which would otherwise leak
   * the bare id into the turn command and make agy reject it. The probe runs at
   * most once per driver instance even when it fails.
   */
  private async ensureModelVariants(): Promise<void> {
    if (this.modelVariantsAttempted || this.modelVariants.size > 0) return
    this.modelVariantsAttempted = true
    const result = await runAgy(['models'], AGY_PROBE_TIMEOUT_MS, this.accountEnvironment)
    if (result.succeeded) this.modelVariants = parseAntigravityModels(result.stdout).variants
  }

  protected async buildTurnCommand(
    projectPath: string,
    session: PersistentCliSession,
    options: SendPromptOptions
  ): Promise<CliTurnCommand> {
    const attached = await attachmentReferences(options.attachments)
    const prompt = [options.systemPrompt, attached, options.text].filter(Boolean).join('\n\n')
    // agy's custom flag parser treats `--output-format` (and its value) as part
    // of the prompt unless the prompt directly follows `-p`. The prompt must
    // come immediately after `-p`, with every flag after it, or print mode
    // silently emits the model's plain-text response instead of NDJSON events.
    // Antigravity keeps its model workspace separate from the process cwd.
    // Register the resolved scope root explicitly or relative repository paths
    // are rewritten beneath Antigravity's scratch directory and file writes are
    // then rejected as invalid conversation-artifact paths.
    const args: string[] = [
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--add-dir',
      projectPath
    ]
    if (session.nativeSessionId) args.push('--conversation', session.nativeSessionId)
    if (options.settings.modelId && options.settings.modelId !== 'default') {
      await this.ensureModelVariants()
      args.push(
        '--model',
        this.resolveModelId(options.settings.modelId, options.settings.thinkingLevel)
      )
    }
    if (options.readOnly) args.push('--mode', 'plan')
    if (isUnrestrictedLevel(options.settings.permissionLevel)) {
      args.push('--dangerously-skip-permissions')
    } else {
      // Print mode cannot display Antigravity's approval cards. Leaving its
      // default request-review policy active auto-denies the first protected
      // tool, after which the CLI exits successfully with an empty response.
      // Auto Review therefore auto-approves inside Antigravity's OS sandbox;
      // Full Access is the only tier that runs without that containment.
      args.push('--sandbox', '--dangerously-skip-permissions')
    }
    // Agentic turns routinely outlive the 5m print default; give the agent a
    // generous ceiling so the turn is not cut off mid-implementation.
    args.push('--print-timeout', '30m')

    const turnIndex = session.messages.filter((message) => message.role === 'assistant').length + 1
    const turnState: AntigravityTurnState = {
      turnIndex,
      messageId: `antigravity:${session.id}:${turnIndex}`,
      createdAt: Date.now(),
      text: '',
      streamedTextDelta: false,
      parts: [],
      started: false,
      conversationId: session.nativeSessionId,
      brainThinking: new Map(),
      firstStepIndex: undefined,
      previousError: session.nativeSessionId ? this.previousConversationError(session) : undefined,
      resultError: undefined,
      resultSeen: false,
      timelineAnchor: 0,
      elapsedMs: 0,
      promotedQuestions: new Set(),
      questionRequestIds: new Set(),
      expectsProcessStop: false
    }
    this.turnStates.set(session.id, turnState)
    this.continuationOptions.set(session.id, {
      ...options,
      settings: { ...options.settings },
      attachments: [...options.attachments]
    })
    // agy persists the per-step thinking text to its brain transcript, which
    // the headless stream omits. Tail that transcript for the duration of the
    // turn so the working trace shows live thinking text. The conversation id
    // is known up front for resumed conversations; a fresh conversation's id
    // arrives on the stream, so the watcher starts lazily on first sight of it
    // via `onJsonRecord`.
    if (turnState.conversationId) {
      this.startBrainTraceWatcher(
        session.id,
        turnState,
        session,
        projectPath,
        turnState.conversationId,
        // A resumed conversation's transcript already holds every earlier
        // turn, so this turn tails only what agy appends from here on.
        true
      )
    }
    const environment = await buildProcessEnvironmentAsync({
      ...process.env,
      ...this.accountEnvironment
    })
    // Keep a turn from letting the CLI update itself mid-session: the stamp the
    // CLI throttles its own updater with is refreshed right before it starts.
    await holdAntigravitySelfUpdate(environment)
    return {
      command: 'agy',
      args,
      env: environment,
      onJsonRecord: (value) => {
        if (turnState.conversationId) return
        const conversationId = stringValue(record(value)?.['conversation_id'])
        if (!conversationId) return
        turnState.conversationId = conversationId
        this.startBrainTraceWatcher(session.id, turnState, session, projectPath, conversationId)
      },
      onProcessExit: () => {
        // Keep tailing briefly so thinking agy flushes at exit is captured.
        this.scheduleBrainTraceWatcherStop(session.id)
      },
      suppressIdle: () => turnState.questionRequestIds.size > 0,
      isExpectedExit: () => turnState.expectsProcessStop
    }
  }

  protected parseJsonLine(value: unknown, context: CliLineParseContext): CliLineParseResult | null {
    const state = this.turnStates.get(context.sessionId)
    if (!state) return null
    const parsed = mapAntigravityRecord(value, context, state)
    // Remember what agy said about the conversation so the next turn can tell a
    // fresh failure from a replay of this one.
    if (state.resultSeen && state.conversationId) {
      if (state.resultError) this.conversationErrors.set(state.conversationId, state.resultError)
      else this.conversationErrors.delete(state.conversationId)
    }
    return parsed
  }

  /**
   * Tail Antigravity's brain transcript for the duration of a turn. agy strips
   * thought summaries from headless streams, but persists the per-step thinking
   * text to `~/.gemini/antigravity-cli/brain/<conversation_id>/.../transcript.jsonl`
   * incrementally as the run progresses. New `PLANNER_RESPONSE` entries are
   * joined onto the streamed step timeline by `step_index` and re-emitted as
   * text-filled reasoning cards, so the working trace shows live thinking.
   */
  private startBrainTraceWatcher(
    sessionId: string,
    turnState: AntigravityTurnState,
    session: PersistentCliSession,
    projectPath: string,
    conversationId: string,
    /** True when the transcript already holds earlier turns that must be skipped. */
    skipExistingEntries = false
  ): void {
    this.stopBrainTraceWatcher(sessionId)
    const watcher: AntigravityBrainTraceWatcher = {
      turnState,
      session,
      projectPath,
      conversationId,
      offset: skipExistingEntries
        ? brainTranscriptSize(conversationId, this.accountEnvironment)
        : 0,
      pending: '',
      giveUpAfter: Date.now() + ANTIGRAVITY_BRAIN_FIND_TIMEOUT_MS,
      timer: null,
      stopTimer: null,
      stopping: false
    }
    watcher.timer = setInterval(() => {
      void this.pollBrainTrace(sessionId, watcher)
    }, ANTIGRAVITY_BRAIN_POLL_MS)
    this.brainTraceWatchers.set(sessionId, watcher)
  }

  private stopBrainTraceWatcher(sessionId: string): void {
    const watcher = this.brainTraceWatchers.get(sessionId)
    if (!watcher) return
    if (watcher.timer) clearInterval(watcher.timer)
    if (watcher.stopTimer) clearTimeout(watcher.stopTimer)
    this.brainTraceWatchers.delete(sessionId)
  }

  /** Keep tailing briefly after process exit to catch agy's final flushes. */
  private scheduleBrainTraceWatcherStop(sessionId: string): void {
    const watcher = this.brainTraceWatchers.get(sessionId)
    if (!watcher || watcher.stopTimer) return
    watcher.stopping = true
    watcher.stopTimer = setTimeout(() => {
      this.stopBrainTraceWatcher(sessionId)
    }, ANTIGRAVITY_BRAIN_TAIL_GRACE_MS)
  }

  private async pollBrainTrace(
    sessionId: string,
    watcher: AntigravityBrainTraceWatcher
  ): Promise<void> {
    if (this.turnStates.get(sessionId) !== watcher.turnState) {
      this.stopBrainTraceWatcher(sessionId)
      return
    }
    try {
      const path = brainTranscriptPath(watcher.conversationId, this.accountEnvironment)
      if (!existsSync(path)) {
        if (Date.now() > watcher.giveUpAfter) this.stopBrainTraceWatcher(sessionId)
        return
      }
      const handle = await open(path, 'r')
      let grew = false
      try {
        const stat = await handle.stat()
        if (stat.size <= watcher.offset) return
        const buffer = Buffer.alloc(stat.size - watcher.offset)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, watcher.offset)
        watcher.offset += bytesRead
        watcher.pending += buffer.toString('utf8')
        grew = true
      } finally {
        await handle.close()
      }
      if (!grew) return
      const lines = watcher.pending.split(/\r?\n/u)
      watcher.pending = lines.pop() ?? ''
      for (const line of lines) {
        const parsed = parseBrainTraceLine(line)
        if (!parsed) continue
        // agy numbers steps per conversation, so a resumed turn starts above
        // the previous turn's range. Anything below this turn's first streamed
        // step belongs to an earlier turn and is dropped before it can surface
        // as a phantom thinking card in the current message.
        const floor = watcher.turnState.firstStepIndex
        if (floor !== undefined && parsed.stepIndex < floor) continue
        const parts: AgentPart[] = []
        const events: SessionAgentEvent[] = []
        // A later brain entry for the same step is an agy-side revision; the
        // merge helper dedupes identical text and re-emits revised text.
        if (parsed.thinking !== undefined) {
          const part = mergeBrainThinking(watcher.turnState, parsed.stepIndex, parsed.thinking)
          if (part) parts.push(part)
        }
        let questionRequestId: string | undefined
        const question = parsed.question
        if (question && !watcher.turnState.promotedQuestions.has(parsed.stepIndex)) {
          watcher.turnState.promotedQuestions.add(parsed.stepIndex)
          const part = brainQuestionPart(
            watcher.turnState,
            parsed.stepIndex,
            question.tool,
            question.input
          )
          // Question request ids travel through renderer IPC, which accepts
          // only [A-Za-z0-9._-]; the message-scoped tool call id carries colons.
          questionRequestId = part.callID.replace(/[^a-zA-Z0-9._-]/gu, '-')
          watcher.turnState.questionRequestIds.add(questionRequestId)
          parts.push(part)
          events.push({
            type: 'question.asked',
            sessionId,
            requestId: questionRequestId,
            questions: normalizeAgentQuestions(question.input),
            tool: { messageID: watcher.turnState.messageId, callID: part.callID }
          })
        }
        if (parts.length === 0 && events.length === 0) continue
        const partEvents: SessionAgentEvent[] = parts.map((part) => ({
          type: 'message.part.updated',
          sessionId,
          part
        }))
        this.applyParseResult(
          {
            messages: [antigravityMessage(watcher.turnState)],
            events: [...partEvents, ...events]
          },
          watcher.session
        )
        if (questionRequestId) {
          // agy's headless ask_question executor resolves itself with empty
          // answers after a few seconds. Stop right here and resume from the
          // user's actual answer instead of letting the empty auto-answer turn
          // become the model's context.
          watcher.turnState.expectsProcessStop = true
          this.stopActiveProcess(sessionId)
          this.stopBrainTraceWatcher(sessionId)
          return
        }
      }
    } catch (error) {
      // The transcript appears when agy first persists the run and may be
      // truncated mid-write; failures here must never break the turn.
      Logger.dev('Antigravity brain trace tail skipped a poll:', error)
    }
  }

  /**
   * Resume a question-blocked Antigravity turn with the user's answers. agy's
   * headless `ask_question` executor never blocks; it auto-resolves with empty
   * answers, so the driver stops the turn at the question boundary and restarts
   * it with the user's answers woven into a continuation prompt.
   */
  override async replyToQuestion(
    projectPath: string,
    sessionId: string,
    requestId: string,
    answers: string[][]
  ): Promise<void> {
    const options = this.continuationOptions.get(sessionId)
    if (!options) throw new QuestionRequestGoneError(sessionId, requestId, this.name)
    const formatted = answers
      .map((values, index) => `${index + 1}. ${values.join(', ')}`)
      .join('\n')
    await this.continueAfterQuestion(
      projectPath,
      sessionId,
      `The user answered Antigravity's earlier ask_question prompt through CodeInOven:\n${formatted}\nContinue from these answers without asking the same question again.`
    )
  }

  override async rejectQuestion(
    projectPath: string,
    sessionId: string,
    requestId: string
  ): Promise<void> {
    const options = this.continuationOptions.get(sessionId)
    if (!options) throw new QuestionRequestGoneError(sessionId, requestId, this.name)
    await this.continueAfterQuestion(
      projectPath,
      sessionId,
      "The user dismissed Antigravity's earlier ask_question prompt. Continue without that answer, or explain why the task cannot continue."
    )
  }

  private async continueAfterQuestion(
    projectPath: string,
    sessionId: string,
    text: string
  ): Promise<void> {
    const options = this.continuationOptions.get(sessionId)
    if (!options) return
    // Consume first so a double resolution (answer racing dismiss) never
    // dispatches two continuation turns.
    this.continuationOptions.delete(sessionId)
    const continuationText = [
      'Continue this CodeInOven-managed task without relying on Antigravity session memory.',
      `Active task context:\n${options.text}`,
      `New interaction result:\n${text}`
    ].join('\n\n')
    this.hiddenContinuationSessions.add(sessionId)
    try {
      await this.settleActiveProcess(sessionId)
      const previousState = this.turnStates.get(sessionId)
      if (previousState?.expectsProcessStop) this.turnStates.delete(sessionId)
      await this.sendPrompt(projectPath, {
        ...options,
        sessionId,
        text: continuationText,
        attachments: [...options.attachments]
      })
    } finally {
      this.hiddenContinuationSessions.delete(sessionId)
    }
  }

  protected override appendUserMessage(
    session: PersistentCliSession,
    options: Pick<SendPromptOptions, 'text' | 'attachments' | 'userMessageId'>
  ): void {
    super.appendUserMessage(session, options)
    if (!this.hiddenContinuationSessions.has(session.id)) return
    const message = session.messages.findLast((candidate) => candidate.role === 'user')
    if (message) message.visibility = 'hidden'
  }

  override async deleteSession(projectPath: string, sessionId: string): Promise<void> {
    this.stopBrainTraceWatcher(sessionId)
    this.continuationOptions.delete(sessionId)
    this.hiddenContinuationSessions.delete(sessionId)
    this.turnStates.delete(sessionId)
    await super.deleteSession(projectPath, sessionId)
  }

  dispose(): void {
    for (const sessionId of [...this.brainTraceWatchers.keys()]) {
      this.stopBrainTraceWatcher(sessionId)
    }
    this.brainTraceWatchers.clear()
    this.turnStates.clear()
    this.continuationOptions.clear()
    this.hiddenContinuationSessions.clear()
    this.conversationErrors.clear()
    this.modelVariants.clear()
    super.dispose()
  }
}
