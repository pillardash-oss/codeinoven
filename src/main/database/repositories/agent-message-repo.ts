import { createHash } from 'crypto'
import { capDecodedParts, capPersistedParts } from '../../chat/bounded-tool-output'
import { stripThinkingArtifacts } from '../../../lib/agent-text-artifacts'
import { assistantResultText } from '../../../lib/assistant-result'
import { isAppPublishedMessageId } from '../../../lib/published-messages'
import type { Database } from '../database'
import type {
  AgentMessage,
  AgentMessageOrigin,
  AgentMessageVisibility,
  AgentPart,
  AgentTokenUsage,
  AssistantPreview,
  MessageAuthor,
  NormalizedUsage,
  ThinkingLevel,
  ThreadMessageCursor,
  ThreadMessagePage,
  UsageBearingMessage,
  UserMessageSummary
} from '../../../lib/types'
import { attachmentGrantStatements, syncAttachmentGrants } from './attachment-grant-repo'

/**
 * Display summary of a user-authored agent message (mirrors the renderer's
 * `messageText`). A message an app action produced   an answered question, a
 * connection retry, a spec apply   carries only a `user-presentation` part and
 * no text, so reading text parts alone left its history row blank. The action
 * and its body are the row's real content, and the flag tells the history
 * panel to draw it as an action instead of an authored message.
 */
function summarizeUserMessage(partsJson: string): { content: string; isAction: boolean } {
  const parts = JSON.parse(partsJson) as AgentPart[]
  const text = parts
    .filter((p): p is Extract<AgentPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
  const presentation = parts.find(
    (p): p is Extract<AgentPart, { type: 'user-presentation' }> => p.type === 'user-presentation'
  )
  if (!presentation) return { content: text, isAction: false }
  const { action, body } = presentation.presentation
  return {
    content: [action, body].filter(Boolean).join('\n\n'),
    isAction: text.trim().length === 0
  }
}

/**
 * Plain-text content of an agent message used for full-text search indexing.
 *
 * The corpus is deliberately the words the people in the conversation wrote:
 * the user's request (text, or the presentation an app action produced) and the
 * agent's own reply. Nothing else is searchable.
 *
 * Human search and the agent's `search_threads` read this same text, through
 * FTS and through the embedding index, so what is good for one is good for the
 * other: a person searches for what was said, never for the command that ran or
 * the sub-agent that reported. Reasoning is excluded for the same reason as
 * tool calls   it is working noise the conversation never actually showed, and
 * indexing it made searches match text the user cannot see. Tool calls and
 * results stay out permanently; an agent that needs them reads the mirror by
 * thread id with `read_messages`, which returns them with the turn.
 */
export function partsToSearchText(parts: AgentPart[]): string {
  const chunks: string[] = []
  for (const part of parts) {
    switch (part.type) {
      case 'text':
        if (part.text) chunks.push(part.text)
        break
      case 'question': {
        const answer = part.question.answer?.trim()
        chunks.push(`Question: ${part.question.prompt}${answer ? `\nAnswer: ${answer}` : ''}`)
        break
      }
      case 'user-presentation': {
        const { action, body } = part.presentation
        chunks.push(`${action}${body ? `\n${body}` : ''}`)
        break
      }
      default:
        break
    }
  }
  return chunks.join('\n')
}

/**
 * The one-line excerpt the assistant list shows for a message.
 *
 * A user row already has a display summary that understands app actions, so it
 * reuses that; an assistant row contributes only its spoken text, never its
 * reasoning. Whitespace collapses to single spaces and the line is cut on a word
 * boundary, because the row truncates by width and a half word reads as a bug.
 */
const PREVIEW_MAX_CHARACTERS = 140

function previewText(partsJson: string, role: string): string {
  let raw: string
  try {
    if (role === 'user') {
      raw = summarizeUserMessage(partsJson).content
    } else {
      const parts = JSON.parse(partsJson) as AgentPart[]
      const spoken = parts
        .filter((part): part is Extract<AgentPart, { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join(' ')
      // A run's answer is wrapped in the app's own `<assistant_result>` transport
      // tags, and the conversation view has always shown the text inside them.
      // The preview is the same line to the user, so a message that carries the
      // envelope is read through the same extraction, while an ordinary message
      // with no boundary stays exactly as it was written. `streaming` keeps a
      // half-written tag from surfacing while the run is still producing it.
      raw = /<\/?assistant_(?:result|detail)\b/iu.test(spoken)
        ? assistantResultText(spoken, true)
        : spoken
    }
  } catch {
    return ''
  }
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (flat.length <= PREVIEW_MAX_CHARACTERS) return flat
  const cut = flat.slice(0, PREVIEW_MAX_CHARACTERS)
  const boundary = cut.lastIndexOf(' ')
  return `${(boundary > 60 ? cut.slice(0, boundary) : cut).trimEnd()}…`
}

/** Persisted column values that participate in a message's content identity. */
export interface PersistedMessageRow {
  role: string
  origin: string
  visibility: string
  parts: string
  search_text: string
  transport_parts: string | null
  transport_origin: string | null
  model_id: string | null
  provider_id: string | null
  harness_id: string | null
  account_id: string | null
  account_label: string | null
  oven_id: string | null
  oven_label: string | null
  oven_appearance_json: string | null
  thinking_level: string | null
  references_json: string | null
  project_references_json: string | null
  author: string | null
  created_at: number
  completed_at: number | null
  cost: number | null
  tokens_json: string | null
  normalized_usage_json: string | null
  rate_limits_json: string | null
  usage_credits_json: string | null
  context_window: number | null
  context_used: number | null
  context_estimated: number | null
  generation_ms: number | null
  error: string | null
  structured_output: string | null
}

/**
 * Stable content fingerprint of a persisted agent message row. The delta sync
 * compares this hash against the stored `content_hash` so unchanged messages  
 * identical JSON, search text, and metadata   are never re-stringified or
 * rewritten on a transcript sync.
 */
export function hashPersistedRow(row: PersistedMessageRow): string {
  const parts = [
    row.role,
    row.origin,
    row.visibility,
    row.parts,
    row.search_text,
    row.transport_parts ?? '',
    row.transport_origin ?? '',
    row.model_id ?? '',
    row.provider_id ?? '',
    row.harness_id ?? '',
    row.account_id ?? '',
    row.account_label ?? '',
    row.oven_id ?? '',
    row.oven_label ?? '',
    row.oven_appearance_json ?? '',
    row.thinking_level ?? '',
    row.references_json ?? '',
    row.project_references_json ?? '',
    row.author ?? '',
    String(row.created_at),
    String(row.completed_at ?? ''),
    String(row.cost ?? ''),
    row.tokens_json ?? '',
    row.normalized_usage_json ?? '',
    row.rate_limits_json ?? '',
    row.usage_credits_json ?? '',
    String(row.context_window ?? ''),
    String(row.context_used ?? ''),
    String(row.generation_ms ?? ''),
    row.error ?? '',
    row.structured_output ?? ''
  ]
  return createHash('sha256').update(parts.join('\u0000')).digest('hex')
}

export interface AgentMessageRow {
  id: string
  thread_id: string
  session_id: string | null
  role: string
  origin: string
  visibility: string
  parts: string
  /** Only present when the read explicitly selects the FTS text column. */
  search_text?: string
  content_hash: string | null
  transport_parts: string | null
  transport_origin: string | null
  model_id: string | null
  provider_id: string | null
  harness_id: string | null
  account_id: string | null
  account_label: string | null
  oven_id: string | null
  oven_label: string | null
  oven_appearance_json: string | null
  thinking_level: string | null
  references_json: string | null
  project_references_json: string | null
  author: string | null
  created_at: number
  completed_at: number | null
  cost: number | null
  tokens_json: string | null
  normalized_usage_json: string | null
  rate_limits_json: string | null
  usage_credits_json: string | null
  context_window: number | null
  context_used: number | null
  context_estimated: number | null
  generation_ms: number | null
  error: string | null
  structured_output: string | null
}

/** Per-thread watermark of the last provider transcript sync. */
export interface ProviderSyncCursor {
  sessionId: string
  messageCount: number
  lastMessageId: string
  syncedAt: number
}

/**
 * A prompt's text, normalized, so a provider transcript's copy of a prompt can be
 * matched to the row the app itself persisted when the user sent it.
 *
 * A harness that keeps its own transcript (pi's native `.jsonl`, a resumed or a
 * seeded session) re-imports every user message under an id of its own making,
 * and a positional id scheme renumbers on every re-parse. The app already stored
 * that prompt under the id it minted at send time, so persisting the imported
 * copy put the same prompt on screen twice: once as the row the app wrote and
 * once as the harvested one, which also split the transcript into a spurious
 * extra turn at the second copy.
 */
function userPromptTextKey(role: string, text: string): string | null {
  if (role !== 'user') return null
  const normalized = text.replace(/\s+/gu, ' ').trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

/** How close a harvested prompt has to sit to the row the app wrote for the
 *  same prompt when their text cannot be compared (attachments, injected
 *  context). A harness records the user message as it receives it, so the gap
 *  is milliseconds; the window only has to survive clock and batching jitter. */
const DUPLICATE_PROMPT_WINDOW_MS = 2_000

/** Explicit outcome of a delta-only transcript sync. */
export interface ProviderDeltaSyncResult {
  /** Messages appended or updated by this sync. */
  applied: number
  /** Messages already persisted with identical content (no write performed). */
  skipped: number
  /** Messages skipped because the id already belongs to another thread/session. */
  collisions: number
  /** Provider copies of a prompt the app already persisted under its own id. */
  duplicatedPrompts: number
  /** Total mirrored conversation messages after this sync. */
  total: number
  /** Cursor advanced by this sync; null on a true noop (nothing was written). */
  cursor: ProviderSyncCursor | null
  /** True when nothing changed and zero database writes were performed. */
  noop: boolean
}

/**
 * Remove a thinking tag a harness leaked into an assistant text part.
 *
 * The mirror keeps what arrived, and the driver strips the tag before it is
 * persisted now. Rows written before that still hold it, so a read-side pass
 * keeps restored conversations clean without rewriting the stored record. The
 * array and its parts are only rebuilt when something actually changed, so a
 * clean message keeps its identity for the cache's merge comparisons.
 */
function stripStoredThinkingArtifacts(role: string, parts: AgentPart[]): AgentPart[] {
  if (role !== 'assistant') return parts
  let changed = false
  const cleaned = parts.map((part) => {
    if (part.type !== 'text') return part
    const text = stripThinkingArtifacts(part.text)
    if (text === part.text) return part
    changed = true
    return { ...part, text }
  })
  return changed ? cleaned : parts
}

/**
 * The speaking assistant of a group message, read back from its snapshot.
 *
 * A row whose snapshot is corrupt reads as an author-less message, which renders
 * as the thread's own assistant rather than breaking the transcript, and only the
 * fields the snapshot actually carries are kept.
 */
function parseMessageAuthor(raw: string): MessageAuthor | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const record = parsed as Record<string, unknown>
  const assistantId = typeof record['assistantId'] === 'string' ? record['assistantId'] : ''
  const name = typeof record['name'] === 'string' ? record['name'] : ''
  if (assistantId.length === 0 || name.length === 0) return undefined
  const optional = (key: keyof MessageAuthor): string | undefined =>
    typeof record[key] === 'string' ? (record[key] as string) : undefined
  const icon = optional('icon')
  const iconType = optional('iconType')
  const customSvg = optional('customSvg')
  const color = optional('color')
  return {
    assistantId,
    name,
    ...(icon === undefined ? {} : { icon }),
    ...(iconType === undefined ? {} : { iconType }),
    ...(customSvg === undefined ? {} : { customSvg }),
    ...(color === undefined ? {} : { color })
  }
}

function rowToMessage(row: AgentMessageRow, includeTransport = false): AgentMessage {
  // Defensive read-side cap: threads persisted before the persist-time output
  // cap existed can still carry multi-megabyte tool outputs in their rows.
  // Capping at decode time keeps every later consumer (transcript page loads,
  // forks, exports) bounded even for legacy rows.
  const decodedParts = stripStoredThinkingArtifacts(
    row.role,
    capDecodedParts(JSON.parse(row.parts) as AgentPart[])
  )
  return {
    id: row.id,
    role: row.role as 'user' | 'assistant',
    // `inlineArtifact` has no column: app-published rows are recognized by their
    // stable id prefix, so the flag survives a reload. Without this the row merges
    // into the surrounding turn and its content folds away inside the working
    // trace, which is what made a cited card render as nothing at all.
    ...(isAppPublishedMessageId(row.id) ? { inlineArtifact: true as const } : {}),
    origin: row.origin as AgentMessageOrigin,
    ...(row.visibility !== 'conversation'
      ? { visibility: row.visibility as AgentMessageVisibility }
      : {}),
    parts: decodedParts,
    ...(includeTransport && row.transport_parts
      ? { transportParts: JSON.parse(row.transport_parts) }
      : {}),
    ...(includeTransport && row.transport_origin
      ? { transportOrigin: row.transport_origin as AgentMessageOrigin }
      : {}),
    modelId: row.model_id ?? undefined,
    providerId: row.provider_id ?? undefined,
    harnessId: row.harness_id ?? undefined,
    accountId: row.account_id ?? undefined,
    accountLabel: row.account_label ?? undefined,
    ovenId: row.oven_id ?? undefined,
    ovenLabel: row.oven_label ?? undefined,
    ovenAppearance: row.oven_appearance_json
      ? (JSON.parse(row.oven_appearance_json) as AgentMessage['ovenAppearance'])
      : undefined,
    thinkingLevel: row.thinking_level ? (row.thinking_level as ThinkingLevel) : undefined,
    references: row.references_json ? JSON.parse(row.references_json) : undefined,
    projectReferences: row.project_references_json
      ? JSON.parse(row.project_references_json)
      : undefined,
    ...(row.author ? { author: parseMessageAuthor(row.author) } : {}),
    createdAt: row.created_at,
    completedAt: row.completed_at ?? undefined,
    cost: row.cost ?? undefined,
    tokens: row.tokens_json ? JSON.parse(row.tokens_json) : undefined,
    normalizedUsage: row.normalized_usage_json ? JSON.parse(row.normalized_usage_json) : undefined,
    rateLimits: row.rate_limits_json ? JSON.parse(row.rate_limits_json) : undefined,
    credits: row.usage_credits_json ? JSON.parse(row.usage_credits_json) : undefined,
    contextWindow: row.context_window ?? undefined,
    contextUsed: row.context_used ?? undefined,
    ...(row.context_estimated === 1 ? { contextEstimated: true } : {}),
    generationMs: row.generation_ms ?? undefined,
    error: row.error ?? undefined,
    structuredOutput: row.structured_output ? JSON.parse(row.structured_output) : undefined
  }
}

/**
 * Minimal SQL executor surface shared by the main-thread repo and the database
 * maintenance worker so the delta-sync core has a single source of truth.
 * `Database` and the worker's connection adapter both satisfy it.
 */
export interface ProviderDeltaSyncExecutor {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[]
  run(sql: string, ...params: unknown[]): void
  transaction<T>(fn: () => T): T
}

/** Persisted column values of one encoded agent message. */
export interface EncodedAgentMessage {
  id: string
  threadId: string
  sessionId: string | null
  role: string
  origin: string
  visibility: string
  partsJson: string
  searchText: string
  contentHash: string
  transportPartsJson: string | null
  transportOrigin: string | null
  modelId: string | null
  providerId: string | null
  harnessId: string | null
  accountId: string | null
  accountLabel: string | null
  ovenId: string | null
  ovenLabel: string | null
  ovenAppearanceJson: string | null
  thinkingLevel: string | null
  referencesJson: string | null
  projectReferencesJson: string | null
  authorJson: string | null
  createdAt: number
  completedAt: number | null
  cost: number | null
  tokensJson: string | null
  normalizedUsageJson: string | null
  tokensTotal: number | null
  rateLimitsJson: string | null
  creditsJson: string | null
  contextWindow: number | null
  contextUsed: number | null
  contextEstimated: number | null
  generationMs: number | null
  error: string | null
  structuredOutputJson: string | null
}

/**
 * Encode a message into its persisted column values plus the content hash.
 * Shared by the single-message upsert, the batched delta sync, and the
 * maintenance worker so every path hashes and serializes identically.
 */
export function encodeAgentMessage(
  message: AgentMessage,
  threadId: string,
  sessionId?: string
): EncodedAgentMessage {
  const targetSessionId = sessionId ?? null
  const origin = message.origin ?? (sessionId ? 'subagent' : 'provider')
  const visibility = message.visibility ?? (sessionId ? 'subagent_trace' : 'conversation')
  const partsJson = JSON.stringify(capPersistedParts(message.parts))
  const searchText = partsToSearchText(message.parts)
  const transportPartsJson = message.transportParts ? JSON.stringify(message.transportParts) : null
  const transportOrigin = message.transportOrigin ?? null
  const modelId = message.modelId ?? null
  const providerId = message.providerId ?? null
  const harnessId = message.harnessId ?? null
  const accountId = message.accountId ?? null
  const accountLabel = message.accountLabel ?? null
  const ovenId = message.ovenId ?? null
  const ovenLabel = message.ovenLabel ?? null
  const ovenAppearanceJson = message.ovenAppearance ? JSON.stringify(message.ovenAppearance) : null
  const thinkingLevel = message.thinkingLevel ?? null
  const referencesJson = message.references ? JSON.stringify(message.references) : null
  const projectReferencesJson = message.projectReferences
    ? JSON.stringify(message.projectReferences)
    : null
  const authorJson = message.author ? JSON.stringify(message.author) : null
  const createdAt = message.createdAt
  const completedAt = message.completedAt ?? null
  const cost = message.cost ?? null
  const tokensJson = message.tokens ? JSON.stringify(message.tokens) : null
  const normalizedUsageJson = message.normalizedUsage
    ? JSON.stringify(message.normalizedUsage)
    : null
  const tokensTotal = message.tokens?.total ?? null
  const rateLimitsJson = message.rateLimits ? JSON.stringify(message.rateLimits) : null
  const creditsJson = message.credits ? JSON.stringify(message.credits) : null
  const contextWindow = message.contextWindow ?? null
  const contextUsed = message.contextUsed ?? null
  const contextEstimated = message.contextEstimated === true ? 1 : 0
  const generationMs = message.generationMs ?? null
  const error = message.error ?? null
  const structuredOutputJson =
    message.structuredOutput !== undefined ? JSON.stringify(message.structuredOutput) : null
  const contentHash = hashPersistedRow({
    role: message.role,
    origin,
    visibility,
    parts: partsJson,
    search_text: searchText,
    transport_parts: transportPartsJson,
    transport_origin: transportOrigin,
    model_id: modelId,
    provider_id: providerId,
    harness_id: harnessId,
    account_id: accountId,
    account_label: accountLabel,
    oven_id: ovenId,
    oven_label: ovenLabel,
    oven_appearance_json: ovenAppearanceJson,
    thinking_level: thinkingLevel,
    references_json: referencesJson,
    project_references_json: projectReferencesJson,
    author: authorJson,
    created_at: createdAt,
    completed_at: completedAt,
    cost,
    tokens_json: tokensJson,
    normalized_usage_json: normalizedUsageJson,
    rate_limits_json: rateLimitsJson,
    usage_credits_json: creditsJson,
    context_window: contextWindow,
    context_used: contextUsed,
    context_estimated: contextEstimated,
    generation_ms: generationMs,
    error,
    structured_output: structuredOutputJson
  })
  return {
    id: message.id,
    threadId,
    sessionId: targetSessionId,
    role: message.role,
    origin,
    visibility,
    partsJson,
    searchText,
    contentHash,
    transportPartsJson,
    transportOrigin,
    modelId,
    providerId,
    harnessId,
    accountId,
    accountLabel,
    ovenId,
    ovenLabel,
    ovenAppearanceJson,
    thinkingLevel,
    referencesJson,
    projectReferencesJson,
    authorJson,
    createdAt,
    completedAt,
    cost,
    tokensJson,
    normalizedUsageJson,
    tokensTotal,
    rateLimitsJson,
    creditsJson,
    contextWindow,
    contextUsed,
    contextEstimated,
    generationMs,
    error,
    structuredOutputJson
  }
}

/** The INSERT ... ON CONFLICT statement for one encoded message. */
export function encodeWriteStatement(encoded: EncodedAgentMessage): {
  sql: string
  params: unknown[]
} {
  return {
    sql: `INSERT INTO agent_messages(
      id, thread_id, session_id, role, origin, visibility, parts, search_text, content_hash,
      transport_parts, transport_origin,
      model_id, provider_id, harness_id, account_id, account_label, oven_id, oven_label,
      oven_appearance_json, thinking_level,
      references_json, project_references_json, author,
      created_at, completed_at, cost,
      tokens_json, normalized_usage_json, tokens_total, rate_limits_json, usage_credits_json,
      context_window, context_used, context_estimated, generation_ms, error, structured_output
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      role = excluded.role,
      origin = excluded.origin,
      visibility = excluded.visibility,
      parts = excluded.parts,
      search_text = excluded.search_text,
      content_hash = excluded.content_hash,
      transport_parts = excluded.transport_parts,
      transport_origin = excluded.transport_origin,
      model_id = excluded.model_id,
      provider_id = excluded.provider_id,
      harness_id = excluded.harness_id,
      account_id = excluded.account_id,
      account_label = excluded.account_label,
      oven_id = excluded.oven_id,
      oven_label = excluded.oven_label,
      oven_appearance_json = excluded.oven_appearance_json,
      thinking_level = excluded.thinking_level,
      references_json = excluded.references_json,
      project_references_json = excluded.project_references_json,
      author = excluded.author,
      created_at = excluded.created_at,
      completed_at = excluded.completed_at,
      cost = excluded.cost,
      tokens_json = excluded.tokens_json,
      normalized_usage_json = excluded.normalized_usage_json,
      tokens_total = excluded.tokens_total,
      rate_limits_json = excluded.rate_limits_json,
      usage_credits_json = excluded.usage_credits_json,
      context_window = excluded.context_window,
      context_used = excluded.context_used,
      context_estimated = excluded.context_estimated,
      generation_ms = excluded.generation_ms,
      error = excluded.error,
      structured_output = excluded.structured_output`,
    params: [
      encoded.id,
      encoded.threadId,
      encoded.sessionId,
      encoded.role,
      encoded.origin,
      encoded.visibility,
      encoded.partsJson,
      encoded.searchText,
      encoded.contentHash,
      encoded.transportPartsJson,
      encoded.transportOrigin,
      encoded.modelId,
      encoded.providerId,
      encoded.harnessId,
      encoded.accountId,
      encoded.accountLabel,
      encoded.ovenId,
      encoded.ovenLabel,
      encoded.ovenAppearanceJson,
      encoded.thinkingLevel,
      encoded.referencesJson,
      encoded.projectReferencesJson,
      encoded.authorJson,
      encoded.createdAt,
      encoded.completedAt,
      encoded.cost,
      encoded.tokensJson,
      encoded.normalizedUsageJson,
      encoded.tokensTotal,
      encoded.rateLimitsJson,
      encoded.creditsJson,
      encoded.contextWindow,
      encoded.contextUsed,
      encoded.contextEstimated,
      encoded.generationMs,
      encoded.error,
      encoded.structuredOutputJson
    ]
  }
}

/** Persist one fully-encoded message (INSERT or UPDATE by id). */
export function writeEncodedMessage(
  executor: ProviderDeltaSyncExecutor,
  encoded: EncodedAgentMessage
): void {
  const statement = encodeWriteStatement(encoded)
  executor.run(statement.sql, ...statement.params)
  syncAttachmentGrants(executor, encoded)
}

/**
 * Atomic replace of a thread's conversation mirror: delete conversation rows
 * and any provider cursors, then upsert every message   as a statement batch
 * runnable on the worker's `transaction` command or on the primary connection.
 */
export function buildSaveMessagesStatements(
  threadId: string,
  messages: AgentMessage[]
): Array<{ sql: string; params: unknown[] }> {
  const statements: Array<{ sql: string; params: unknown[] }> = [
    {
      sql: 'DELETE FROM agent_messages WHERE thread_id = ? AND session_id IS NULL',
      params: [threadId]
    },
    { sql: 'DELETE FROM provider_sync_cursors WHERE thread_id = ?', params: [threadId] }
  ]
  for (const message of messages) {
    const encoded = encodeAgentMessage(message, threadId)
    statements.push(encodeWriteStatement(encoded), ...attachmentGrantStatements(encoded))
  }
  return statements
}

/**
 * Append-only, delta-only transcript synchronization.
 *
 * Same-length, same-final-id transcripts are still reconciled message by
 * message against the persisted `content_hash`, so in-place edits to any
 * message are detected and persisted. Only new or changed messages are written,
 * and every write is batched inside a single transaction. When nothing changed
 * (a true noop) the database is not written to at all   not even the cursor row.
 *
 * `sessionId` is the thread's current harness session and keys the cursor.
 */
export function runProviderDeltaSync(
  executor: ProviderDeltaSyncExecutor,
  threadId: string,
  sessionId: string,
  messages: AgentMessage[]
): ProviderDeltaSyncResult {
  const sorted = [...messages].sort(
    (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)
  )
  const last = sorted[sorted.length - 1]
  const lastId = last?.id ?? ''

  // Bulk-load existing identities so unchanged rows are never rewritten and a
  // foreign id (belonging to another thread/session) is never clobbered.
  const existingRows = executor.all<{
    id: string
    content_hash: string | null
    thread_id: string
    session_id: string | null
    role: string
    origin: string
    visibility: string
    search_text: string | null
    created_at: number
  }>(
    `SELECT id, content_hash, thread_id, session_id, role, origin, visibility, search_text,
            created_at
     FROM agent_messages WHERE thread_id = ?`,
    threadId
  )
  const existing = new Map<
    string,
    {
      contentHash: string | null
      threadId: string
      sessionId: string | null
      role: string
      origin: string
      visibility: string
      searchText: string | null
      createdAt: number
    }
  >(
    existingRows.map(
      (row) =>
        [
          row.id,
          {
            contentHash: row.content_hash,
            threadId: row.thread_id,
            sessionId: row.session_id,
            role: row.role,
            origin: row.origin,
            visibility: row.visibility,
            searchText: row.search_text,
            createdAt: row.created_at
          }
        ] as const
    )
  )

  // What the app itself already stored as prompts, and the visible provider
  // copies of those same prompts. A provider transcript copy is never new
  // information: the app persists every prompt it sends, so the copy can only
  // render the same words a second time under a second id.
  const appPromptKeys = new Set<string>()
  const appPromptTimes: number[] = []
  for (const row of existing.values()) {
    if (row.role !== 'user' || row.origin !== 'user') continue
    appPromptTimes.push(row.createdAt)
    const key = userPromptTextKey(row.role, row.searchText ?? '')
    if (key !== null) appPromptKeys.add(key)
  }
  for (const message of sorted) {
    if (message.role !== 'user' || message.origin !== 'user') continue
    appPromptTimes.push(message.createdAt)
    const key = userPromptTextKey(message.role, partsToSearchText(message.parts))
    if (key !== null) appPromptKeys.add(key)
  }
  /**
   * Whether this user row is a provider transcript's copy of a prompt the app
   * already persisted.
   *
   * The text settles it whenever the harvested copy carries the same words. A
   * prompt with attachments or injected context is harvested as its transport
   * text, which never equals the words on screen, so a prompt the app wrote
   * within seconds of the harvested entry is the same prompt as well: a harness
   * records the user message at the instant it received it.
   */
  const isDuplicatePrompt = (
    role: string,
    origin: string,
    text: string,
    createdAt: number
  ): boolean => {
    // Only a harvested provider row can be the copy: an activity notice, a
    // sub-agent envelope and an app prompt all have their own origin, and every
    // one of them is real content rather than a second copy of a prompt.
    if (role !== 'user') return false
    if (origin !== 'provider' && origin !== '') return false
    const key = userPromptTextKey(role, text)
    if (key !== null && appPromptKeys.has(key)) return true
    return appPromptTimes.some((at) => Math.abs(createdAt - at) <= DUPLICATE_PROMPT_WINDOW_MS)
  }
  const duplicatedPromptIds: string[] = []
  if (appPromptTimes.length > 0) {
    for (const row of existingRows) {
      if (row.visibility === 'hidden') continue
      if (isDuplicatePrompt(row.role, row.origin, row.search_text ?? '', row.created_at))
        duplicatedPromptIds.push(row.id)
    }
  }

  let skipped = 0
  let collisions = 0
  let duplicatedPrompts = 0
  const writes: EncodedAgentMessage[] = []
  for (const message of sorted) {
    const existingRow = existing.get(message.id)
    if (existingRow && (existingRow.threadId !== threadId || existingRow.sessionId !== null)) {
      collisions++
      continue
    }
    if (
      isDuplicatePrompt(
        message.role,
        message.origin ?? '',
        partsToSearchText(message.parts),
        message.createdAt
      )
    ) {
      duplicatedPrompts++
      continue
    }
    const encoded = encodeAgentMessage(message, threadId)
    if (existingRow?.contentHash !== null && existingRow?.contentHash === encoded.contentHash) {
      skipped++
      continue
    }
    writes.push(encoded)
  }

  // True noop: nothing changed, so write nothing   not even the cursor row.
  if (writes.length === 0 && collisions === 0 && duplicatedPromptIds.length === 0) {
    return {
      applied: 0,
      skipped,
      collisions,
      duplicatedPrompts,
      total: existing.size,
      cursor: null,
      noop: true
    }
  }

  executor.transaction(() => {
    // Heal rows an earlier sync already wrote as visible duplicates: hide the
    // harvested copy so the prompt stops rendering twice, transcript and
    // history panel alike. Nothing is deleted; the content stays recoverable.
    for (const id of duplicatedPromptIds) {
      executor.run(
        `UPDATE agent_messages SET visibility = 'hidden', parts = '[]', content_hash = NULL
         WHERE thread_id = ? AND id = ?`,
        threadId,
        id
      )
    }
    for (const encoded of writes) {
      writeEncodedMessage(executor, encoded)
    }
  })

  executor.run(
    `INSERT INTO provider_sync_cursors(thread_id, session_id, message_count, last_message_id, synced_at)
     VALUES(?,?,?,?,?)
     ON CONFLICT(thread_id, session_id) DO UPDATE SET
       message_count = excluded.message_count,
       last_message_id = excluded.last_message_id,
       synced_at = excluded.synced_at`,
    threadId,
    sessionId,
    sorted.length,
    lastId,
    Date.now()
  )

  return {
    applied: writes.length + duplicatedPromptIds.length,
    skipped,
    collisions,
    duplicatedPrompts,
    total: sorted.length,
    cursor: { sessionId, messageCount: sorted.length, lastMessageId: lastId, syncedAt: Date.now() },
    noop: false
  }
}

/** One `agent_messages` row selected as a user message. */
interface UserMessageRow {
  id: string
  parts: string
  created_at: number
}

export class AgentMessageRepo {
  constructor(private db: Database) {}

  upsert(message: AgentMessage, threadId: string, sessionId?: string): void {
    const existing = this.db.get<AgentMessageRow>(
      `SELECT id, thread_id, session_id, role, origin, visibility, parts, search_text,
        content_hash,
        transport_parts, transport_origin,
        model_id, provider_id, harness_id,
        references_json, project_references_json,
        created_at, completed_at, cost,
        tokens_json, normalized_usage_json, rate_limits_json, usage_credits_json,
        context_window, context_used, context_estimated, error, structured_output
       FROM agent_messages WHERE id = ?`,
      message.id
    )
    const encoded = encodeAgentMessage(message, threadId, sessionId)
    if (
      existing &&
      (existing.thread_id !== encoded.threadId || existing.session_id !== encoded.sessionId)
    ) {
      throw new Error(`Message ${message.id} already belongs to another thread or session`)
    }

    // The content hash is a stable fingerprint of every persisted field, so a
    // matching hash means no rewrite is needed (unchanged JSON/search text are
    // never rewritten).
    if (existing && existing.content_hash === encoded.contentHash) {
      return
    }

    writeEncodedMessage(this.db, encoded)
  }

  // ── Provider cursors and delta-only transcript sync ────────────────────

  /** Per-thread watermark of the last provider transcript sync. */
  getProviderCursor(threadId: string, sessionId: string): ProviderSyncCursor | null {
    const row = this.db.get<{
      session_id: string
      message_count: number
      last_message_id: string
      synced_at: number
    }>(
      `SELECT session_id, message_count, last_message_id, synced_at
       FROM provider_sync_cursors WHERE thread_id = ? AND session_id = ?`,
      threadId,
      sessionId
    )
    if (!row) return null
    return {
      sessionId: row.session_id,
      messageCount: row.message_count,
      lastMessageId: row.last_message_id,
      syncedAt: row.synced_at
    }
  }

  saveProviderCursor(
    threadId: string,
    sessionId: string,
    messageCount: number,
    lastMessageId: string
  ): void {
    this.db.run(
      `INSERT INTO provider_sync_cursors(thread_id, session_id, message_count, last_message_id, synced_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(thread_id, session_id) DO UPDATE SET
         message_count = excluded.message_count,
         last_message_id = excluded.last_message_id,
         synced_at = excluded.synced_at`,
      threadId,
      sessionId,
      messageCount,
      lastMessageId,
      Date.now()
    )
  }

  /** Forget the transcript watermark after a replace/truncate of the mirror. */
  clearProviderCursor(threadId: string, sessionId: string): void {
    this.db.run(
      'DELETE FROM provider_sync_cursors WHERE thread_id = ? AND session_id = ?',
      threadId,
      sessionId
    )
  }

  /** Forget every transcript watermark for a thread. */
  clearProviderCursorsByThread(threadId: string): void {
    this.db.run('DELETE FROM provider_sync_cursors WHERE thread_id = ?', threadId)
  }

  /** Count of mirrored parent-session (conversation) messages for a thread. */
  countConversationByThread(threadId: string): number {
    const row = this.db.get<{ cnt: number }>(
      'SELECT count(*) as cnt FROM agent_messages WHERE thread_id = ? AND session_id IS NULL',
      threadId
    )
    return row?.cnt ?? 0
  }

  /**
   * Delta-only transcript synchronization (see `runProviderDeltaSync`). Runs on
   * the caller's executor; `ThreadManager` routes this through the maintenance
   * worker in production so the reconciliation never blocks the main process.
   */
  syncProviderDeltas(
    threadId: string,
    sessionId: string,
    messages: AgentMessage[]
  ): ProviderDeltaSyncResult {
    return runProviderDeltaSync(this.db, threadId, sessionId, messages)
  }

  loadByThread(threadId: string, inheritsHistory = true): AgentMessage[] {
    const source = this.pageSource(threadId, inheritsHistory)
    const rows = this.db.all<AgentMessageRow>(
      `${source.sql}
        ORDER BY created_at ASC, id ASC`,
      ...source.params
    )
    return rows.map((row) => rowToMessage(row))
  }

  /**
   * The `FROM`/`WHERE` shape of a thread page read.
   *
   * A fork's transcript is its own rows plus its ancestors', which needs the
   * recursive clause. Every other thread is a plain indexed read by thread id,
   * and asking lineage about it costs a scan of the whole messages table, so the
   * caller answers `inheritsHistory` from one indexed probe on
   * `thread_checkpoints` (see `ThreadTranscriptStore.loadMessagePage`).
   */
  private pageSource(
    threadId: string,
    inheritsHistory: boolean,
    visibility = "visibility IN ('conversation', 'working_trace')"
  ): { sql: string; params: string[] } {
    if (inheritsHistory) {
      return {
        sql: `${MESSAGE_LINEAGE_CTE}
           SELECT ${MESSAGE_READ_COLUMNS_JOINED} ${MESSAGE_LINEAGE_FROM}
             AND session_id IS NULL
             AND ${visibility}`,
        params: [threadId, threadId]
      }
    }
    return {
      sql: `SELECT ${MESSAGE_READ_COLUMNS} FROM agent_messages
         WHERE session_id IS NULL
           AND ${visibility}
           AND ${MESSAGE_OWN_ROWS}`,
      params: [threadId]
    }
  }

  /**
   * Whether this thread owns a fork checkpoint, i.e. inherits history.
   *
   * One indexed seek on `thread_checkpoints`. Callers pass the answer into the
   * read builders so a thread that inherits nothing never pays the lineage
   * shape, which visits every row of the messages table.
   */
  inheritsHistory(threadId: string): boolean {
    const row = this.db.get<{ one: number }>(
      `SELECT 1 AS one FROM thread_checkpoints
        WHERE thread_id = ? AND kind = 'fork' AND parent_thread_id IS NOT NULL
        LIMIT 1`,
      threadId
    )
    return row !== undefined
  }

  loadPageByThread(
    threadId: string,
    before: ThreadMessageCursor | undefined,
    limit: number,
    inheritsHistory = true
  ): ThreadMessagePage {
    // Backward pages are turn-aligned: a page carries at most `limit` trace/
    // assistant rows and extends down to the next older user-role row so the
    // chunk the renderer prepends always ends on "the older user's message"
    // instead of slicing a working trace mid-turn. The scan cap bounds the work
    // for pathological single-turn histories (dozens of compaction windows).
    const scanCap = Math.max(limit * 4, limit + 40)
    const source = this.pageSource(threadId, inheritsHistory)
    const rows = before
      ? this.db.all<AgentMessageRow>(
          `${source.sql}
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
          ...source.params,
          before.createdAt,
          before.createdAt,
          before.id,
          scanCap
        )
      : this.db.all<AgentMessageRow>(
          `${source.sql}
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
          ...source.params,
          scanCap
        )
    // Walk newest → oldest and stop just past the first user-role row that has
    // at most `limit` non-user rows above it. Rows above the boundary are the
    // working-trace entries belonging to that user prompt.
    let end = Math.min(limit, rows.length) - 1
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].role === 'user') {
        if (i === 0 || i > limit) break
        end = i
        break
      }
    }
    const hasOlder = end < rows.length - 1 || rows.length >= scanCap
    return {
      messages: rows
        .slice(0, end + 1)
        .reverse()
        .map((row) => rowToMessage(row)),
      hasOlder
    }
  }

  /**
   * Load a contiguous window of conversation history centered on an arbitrary
   * message id   half older and half newer around the anchor. Used to jump to a
   * message far outside the currently loaded window.
   */
  loadPageAroundByThread(threadId: string, anchorId: string, limit: number): ThreadMessagePage {
    const anchor = this.db.get<{ created_at: number }>(
      `${MESSAGE_LINEAGE_CTE}
       SELECT agent_messages.created_at ${MESSAGE_LINEAGE_FROM}
        AND agent_messages.id = ?`,
      threadId,
      threadId,
      anchorId
    )
    if (!anchor) return { messages: [], hasOlder: false, hasNewer: false }

    const half = Math.max(1, Math.floor(limit / 2))
    const olderRows = this.db.all<AgentMessageRow>(
      `${MESSAGE_LINEAGE_CTE}
       SELECT ${MESSAGE_READ_COLUMNS_JOINED} ${MESSAGE_LINEAGE_FROM}
          AND session_id IS NULL
          AND visibility IN ('conversation', 'working_trace')
          AND (created_at < ? OR (created_at = ? AND id < ?))
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
      threadId,
      threadId,
      anchor.created_at,
      anchor.created_at,
      anchorId,
      half + 1
    )
    const newerRows = this.db.all<AgentMessageRow>(
      `${MESSAGE_LINEAGE_CTE}
       SELECT ${MESSAGE_READ_COLUMNS_JOINED} ${MESSAGE_LINEAGE_FROM}
          AND session_id IS NULL
          AND visibility IN ('conversation', 'working_trace')
          AND (created_at > ? OR (created_at = ? AND id > ?))
        ORDER BY created_at ASC, id ASC
        LIMIT ?`,
      threadId,
      threadId,
      anchor.created_at,
      anchor.created_at,
      anchorId,
      half + 1
    )
    const hasOlder = olderRows.length > half
    const hasNewer = newerRows.length > half
    // The anchor may be an inherited message (a fork's parent row), which is why
    // this read is by id alone: the lineage predicate above already proved the
    // caller may see it.
    const anchorRow = this.db.get<AgentMessageRow>(
      'SELECT * FROM agent_messages WHERE id = ?',
      anchorId
    )
    const rows = [
      ...olderRows.slice(0, half).reverse(),
      ...(anchorRow ? [anchorRow] : []),
      ...newerRows.slice(0, half)
    ]
    return {
      messages: rows.map((row) => rowToMessage(row)),
      hasOlder,
      hasNewer
    }
  }

  /**
   * Every message carrying a file part, oldest-to-newest, read in bounded pages
   * on the worker's connection for fullscreen attachment navigation.
   */
  async loadFilePartMessagesByThreadViaWorker(
    threadId: string,
    inheritsHistory: boolean
  ): Promise<AgentMessage[]> {
    const pageSize = 1000
    const maxPages = 100_000
    const messages: AgentMessage[] = []
    let after: ThreadMessageCursor | undefined
    for (let page = 0; page < maxPages; page++) {
      const built = buildLoadFilePartMessagesPageSql(threadId, after, inheritsHistory)
      const result = await this.db.queryMessagesViaWorker(built.sql, built.params, pageSize)
      if (!result.ok) return []
      messages.push(...result.messages)
      if (!result.truncated || result.messages.length === 0) break
      if (result.messages.length < pageSize) break
      const last = result.messages[result.messages.length - 1]
      after = { createdAt: last.createdAt, id: last.id }
    }
    return messages
  }

  /**
   * The ordering key of one message in one thread, read on the worker.
   *
   * `read_messages` pages backwards from a message id the agent was handed, and
   * resolving that id to its `(created_at, id)` cursor is a single primary-key
   * seek on an interaction path (an agent's own read), so it goes through the
   * worker like every other read there. An id that is not in the thread resolves
   * to undefined, which the caller reports by name instead of silently paging
   * from the newest message.
   */
  async messageCursorViaWorker(
    threadId: string,
    messageId: string
  ): Promise<ThreadMessageCursor | undefined> {
    const result = await this.db.queryViaWorker(
      'SELECT created_at FROM agent_messages WHERE thread_id = ? AND id = ?',
      [threadId, messageId],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Cannot read the message cursor')
    const createdAt = result.rows[0]?.created_at
    return typeof createdAt === 'number' ? { createdAt, id: messageId } : undefined
  }

  /**
   * One checkpoint window's conversation, oldest-to-newest.
   *
   * A checkpoint covers everything written between the previous checkpoint and
   * its own boundary, which is what `read_messages` answers with a
   * `checkpoint_id`: "what did the window that ended at checkpoint 3 do". The
   * mirror rows carry no per-session tag (the thread is the conversation), so
   * the window is a time range, taken from the checkpoint rows themselves.
   */
  async loadCheckpointWindowViaWorker(
    threadId: string,
    fromExclusive: number,
    toInclusive: number,
    limit: number
  ): Promise<AgentMessage[]> {
    const result = await this.db.queryMessagesViaWorker(
      `SELECT ${MESSAGE_READ_COLUMNS} FROM agent_messages
        WHERE thread_id = ? AND session_id IS NULL
          AND visibility IN ('conversation', 'working_trace')
          AND created_at > ? AND created_at <= ?
        ORDER BY created_at ASC, id ASC
        LIMIT ?`,
      [threadId, fromExclusive, toInclusive, Math.max(1, Math.trunc(limit))],
      Math.max(1, Math.trunc(limit))
    )
    if (!result.ok) throw new Error(result.error ?? 'Cannot read the checkpoint window')
    return result.messages
  }

  /**
   * The newest conversation message in each assistant's most recent thread.
   *
   * The assistant list draws one line per row from this, so it is one bounded
   * query over the assistant space rather than a transcript load per row. The
   * subquery walks the thread timeline index (`thread_id, session_id,
   * created_at`), and the assistant space holds tens of threads, so the whole
   * read is a handful of index seeks.
   *
   * Only conversation rows count: a working trace is the agent narrating itself,
   * not what the assistant last said to its owner. The read runs on the worker's
   * connection because it sits on the assistant list's display path, and a read
   * there must never hold the Electron main thread.
   */
  async latestAssistantPreviewsViaWorker(projectId: string): Promise<AssistantPreview[]> {
    const result = await this.db.queryViaWorker(
      `SELECT t.assistant_id AS assistantId, m.role AS role, m.parts AS parts,
              m.created_at AS createdAt
       FROM threads t
       JOIN agent_messages m ON m.id = (
         SELECT m2.id FROM agent_messages m2
         WHERE m2.thread_id = t.id
           AND m2.session_id IS NULL
           AND m2.visibility = 'conversation'
           AND m2.role IN ('user', 'assistant')
           AND m2.parts <> '[]'
           AND (m2.role = 'user' OR m2.parts LIKE '%"type":"text"%')
         ORDER BY m2.created_at DESC, m2.id DESC
         LIMIT 1
       )
       WHERE t.project_id = ? AND t.assistant_id IS NOT NULL AND t.archived = 0`,
      [projectId],
      0
    )
    if (!result.ok) return []
    const rows = result.rows as unknown as Array<{
      assistantId: string
      role: string
      parts: string
      createdAt: number
    }>
    const newest = new Map<string, AssistantPreview>()
    for (const row of rows) {
      const text = previewText(row.parts, row.role)
      if (!text) continue
      const current = newest.get(row.assistantId)
      if (current && current.at >= row.createdAt) continue
      newest.set(row.assistantId, {
        assistantId: row.assistantId,
        role: row.role === 'user' ? 'user' : 'assistant',
        text,
        at: row.createdAt
      })
    }
    return [...newest.values()].sort((a, b) => b.at - a.at)
  }

  /** Every user-authored conversation message, oldest to newest. */
  loadUserMessagesByThread(threadId: string): UserMessageSummary[] {
    const rows = this.db.all<UserMessageRow>(
      `SELECT id, parts, created_at FROM agent_messages
       WHERE thread_id = ? AND session_id IS NULL AND role = 'user'
         AND visibility IN ('conversation', 'working_trace')
       ORDER BY created_at ASC, id ASC`,
      threadId
    )
    return rows.map((row) => {
      const summary = summarizeUserMessage(row.parts)
      return {
        id: row.id,
        content: summary.content,
        isAction: summary.isAction,
        createdAt: row.created_at
      }
    })
  }

  loadAllByThread(threadId: string): AgentMessage[] {
    const rows = this.db.all<AgentMessageRow>(
      `SELECT * FROM agent_messages
       WHERE thread_id = ? AND session_id IS NULL
       ORDER BY created_at ASC`,
      threadId
    )
    return rows.map((row) => rowToMessage(row, true))
  }

  deleteConversationByThread(threadId: string): void {
    this.db.run('DELETE FROM agent_messages WHERE thread_id = ? AND session_id IS NULL', threadId)
  }

  /**
   * Remove specific messages by id, so an app-owned seed can be retired when the
   * app itself changes what it seeds.
   */
  deleteByIds(threadId: string, ids: readonly string[]): void {
    if (ids.length === 0) return
    const placeholders = ids.map(() => '?').join(', ')
    this.db.run(
      `DELETE FROM agent_messages WHERE thread_id = ? AND id IN (${placeholders})`,
      threadId,
      ...ids
    )
  }

  loadBySession(threadId: string, sessionId: string): AgentMessage[] {
    const rows = this.db.all<AgentMessageRow>(
      'SELECT * FROM agent_messages WHERE thread_id = ? AND session_id = ? ORDER BY created_at ASC',
      threadId,
      sessionId
    )
    return rows.map((row) => rowToMessage(row))
  }

  deleteByThread(threadId: string): void {
    this.db.run('DELETE FROM agent_messages WHERE thread_id = ?', threadId)
  }

  deleteBySession(threadId: string, sessionId: string): void {
    this.db.run(
      'DELETE FROM agent_messages WHERE thread_id = ? AND session_id = ?',
      threadId,
      sessionId
    )
  }

  countByThread(threadId: string): number {
    const row = this.db.get<{ cnt: number }>(
      'SELECT count(*) as cnt FROM agent_messages WHERE thread_id = ?',
      threadId
    )
    return row?.cnt ?? 0
  }
}

// ── Shared SQL builders and row mapping (main + worker) ───────────────────

/** Map raw `agent_messages` rows to display-facing messages. */
export function mapMessageRows(rows: unknown[], includeTransport = false): AgentMessage[] {
  return rows.map((row) => rowToMessage(row as AgentMessageRow, includeTransport))
}

/** Map raw `id/parts/created_at` rows to lightweight user-message summaries. */
export function mapUserMessageRows(rows: unknown[]): UserMessageSummary[] {
  return rows.map((row) => {
    const r = row as { id: string; parts: string; created_at: number }
    const summary = summarizeUserMessage(r.parts)
    return {
      id: r.id,
      content: summary.content,
      isAction: summary.isAction,
      createdAt: r.created_at
    }
  })
}

/** ASC cursor condition: strictly after (created_at, id)   for paged loops. */
function afterCursor(after: ThreadMessageCursor | undefined): string {
  return after ? ` AND (created_at > ? OR (created_at = ? AND id > ?))` : ''
}

/**
 * Columns read back for message mapping, excluding `search_text`. The FTS text
 * duplicates the full message content but is never read on the read path, so
 * shipping it across the worker port would roughly double every transcript
 * page's serialized payload.
 */
/**
 * The WITH clause that makes a fork's inherited history part of its transcript.
 *
 * A fork copies no rows: the parent thread is the one place its history lives. So
 * a fork's transcript is its own rows plus the rows of every ancestor up to the
 * message it was cut at, and a fork of a fork reaches its grandparent the same
 * way. The boundary only ever moves backwards along a chain (a fork can only be
 * cut at what its parent showed), so one cutoff — the leaf's — bounds every
 * ancestor.
 *
 * `scope` is the read's driving table: the leaf itself (no cutoff) plus one row
 * per ancestor with the cutoff that applies to it. It is deliberately a table
 * rather than a predicate, because a predicate is what made this read cost a
 * scan: `thread_id = ? OR EXISTS (...)` cannot be answered from
 * `idx_agent_messages_thread_timeline`, so SQLite visited every row of a 134k-row,
 * 850 MB messages table to return one page — measured at 4.1 s for a single
 * fork page, against 6.7 ms once the ancestor list drives the same read.
 *
 * A thread reached by two paths (two fork checkpoints in one chain) appears
 * twice in `lineage`. `scope` collapses it to one row per thread: an ancestor
 * with any unbounded path stays unbounded, otherwise the widest cutoff wins,
 * which is exactly the union of the prefixes those paths describe.
 *
 * The clause takes the leaf's thread id twice: once for the anchor, once for the
 * scope. Non-fork threads pay one indexed probe that returns nothing.
 */
export const MESSAGE_LINEAGE_CTE = `WITH RECURSIVE lineage(thread_id, boundary_at) AS (
  SELECT parent_thread_id, boundary_created_at FROM thread_checkpoints
   WHERE thread_id = ? AND kind = 'fork' AND parent_thread_id IS NOT NULL
  UNION
  SELECT c.parent_thread_id,
         CASE
           WHEN l.boundary_at IS NULL THEN c.boundary_created_at
           WHEN c.boundary_created_at IS NULL THEN l.boundary_at
           ELSE min(l.boundary_at, c.boundary_created_at)
         END
    FROM thread_checkpoints c JOIN lineage l ON c.thread_id = l.thread_id
   WHERE c.kind = 'fork' AND c.parent_thread_id IS NOT NULL
), scope(thread_id, boundary_at) AS (
  SELECT thread_id,
         CASE WHEN count(*) = count(boundary_at) THEN max(boundary_at) END
    FROM (SELECT ? AS thread_id, NULL AS boundary_at
          UNION ALL
          SELECT thread_id, boundary_at FROM lineage)
   GROUP BY thread_id
)`

/**
 * One thread's own rows, for a thread that inherits nothing.
 *
 * The lineage clause is the right answer for a fork and the wrong price for
 * everything else. A thread only has inherited rows when it owns a fork
 * checkpoint: the clause anchors on the leaf's own row, so a thread without one
 * has an empty lineage no matter how many forks descend from it.
 * `AgentMessageRepo.pageSource` decides between the two shapes with one indexed
 * probe on `thread_checkpoints`.
 */
const MESSAGE_OWN_ROWS = 'thread_id = ?'

/**
 * The driving side of a lineage read: the leaf and its ancestors, then their rows.
 *
 * `CROSS JOIN` is load-bearing, not decoration. It pins `scope` to the outer
 * loop, so each ancestor's rows come from one range seek on
 * `idx_agent_messages_thread_timeline`. Without it SQLite is free to drive from
 * `agent_messages` instead, which is the full-table scan this shape exists to
 * avoid.
 *
 * The messages table is left unaliased on purpose: every builder below writes its
 * columns unqualified, and `scope` is always the left side of the join.
 */
export const MESSAGE_LINEAGE_FROM = `FROM scope s CROSS JOIN agent_messages
  WHERE agent_messages.thread_id = s.thread_id
    AND (s.boundary_at IS NULL OR agent_messages.created_at <= s.boundary_at)`

const MESSAGE_READ_COLUMNS = `id, thread_id, session_id, role, origin, visibility, parts,
  content_hash, transport_parts, transport_origin, model_id, provider_id, harness_id,
  account_id, account_label, oven_id, oven_label, oven_appearance_json,
  thinking_level, references_json, project_references_json, author, created_at, completed_at, cost,
  tokens_json, normalized_usage_json, rate_limits_json, usage_credits_json, context_window, context_used,
  context_estimated, generation_ms, error, structured_output`

/**
 * The same projection, qualified to the messages table.
 *
 * A lineage read joins `scope`, which carries a `thread_id` of its own, so an
 * unqualified `thread_id` in the select list is ambiguous. Deriving the
 * qualified list keeps one list of columns to maintain.
 */
const MESSAGE_READ_COLUMNS_JOINED = MESSAGE_READ_COLUMNS.split(',')
  .map((column) => `agent_messages.${column.trim()}`)
  .join(', ')

/**
 * SQL for one bounded page of the mirrored conversation (parent-session rows),
 * ascending, cursor-paged. The worker's `query` command applies the LIMIT.
 */
export function buildLoadByThreadPageSql(
  threadId: string,
  after: ThreadMessageCursor | undefined
): { sql: string; params: unknown[] } {
  const params: unknown[] = [threadId]
  const cursor = afterCursor(after)
  if (after) params.push(after.createdAt, after.createdAt, after.id)
  return {
    sql: `SELECT ${MESSAGE_READ_COLUMNS} FROM agent_messages
      WHERE thread_id = ? AND session_id IS NULL
        AND visibility IN ('conversation', 'working_trace')${cursor}
      ORDER BY created_at ASC, id ASC`,
    params
  }
}

/** SQL for one bounded page of parent-session records (incl. transport prompts).
 *
 * `inheritsHistory` is the same indexed answer `buildLoadPageSql` takes: only a
 * thread that owns a fork checkpoint reads through the lineage clause. This
 * builder runs on every turn (the mirror is merged with the driver's transcript
 * before each send), so paying the lineage read for a thread that inherits
 * nothing charged every turn in the app for a scan of the whole messages table.
 */
export function buildLoadAllPageSql(
  threadId: string,
  after: ThreadMessageCursor | undefined,
  inheritsHistory: boolean
): { sql: string; params: unknown[] } {
  const cursor = afterCursor(after)
  const cursorParams: unknown[] = after ? [after.createdAt, after.createdAt, after.id] : []
  if (!inheritsHistory) {
    return {
      sql: `SELECT ${MESSAGE_READ_COLUMNS} FROM agent_messages
       WHERE thread_id = ? AND session_id IS NULL${cursor}
       ORDER BY created_at ASC, id ASC`,
      params: [threadId, ...cursorParams]
    }
  }
  return {
    // The whole transcript of a fork is its own rows plus the inherited ones, so
    // a rebuilt session's recap reads the same conversation the user sees.
    sql: `${MESSAGE_LINEAGE_CTE}
      SELECT ${MESSAGE_READ_COLUMNS_JOINED} ${MESSAGE_LINEAGE_FROM}
        AND session_id IS NULL${cursor}
       ORDER BY created_at ASC, id ASC`,
    params: [threadId, threadId, ...cursorParams]
  }
}

/** SQL for one bounded page of conversation messages that carry file parts. */
export function buildLoadFilePartMessagesPageSql(
  threadId: string,
  after: ThreadMessageCursor | undefined,
  inheritsHistory: boolean
): { sql: string; params: unknown[] } {
  const cursor = afterCursor(after)
  const cursorParams: unknown[] = after ? [after.createdAt, after.createdAt, after.id] : []
  if (!inheritsHistory) {
    return {
      sql: `SELECT ${MESSAGE_READ_COLUMNS} FROM agent_messages
       WHERE thread_id = ? AND session_id IS NULL
         AND visibility IN ('conversation', 'working_trace')
         AND parts LIKE '%"type":"file"%'${cursor}
       ORDER BY created_at ASC, id ASC`,
      params: [threadId, ...cursorParams]
    }
  }
  return {
    sql: `${MESSAGE_LINEAGE_CTE}
      SELECT ${MESSAGE_READ_COLUMNS_JOINED} ${MESSAGE_LINEAGE_FROM}
        AND session_id IS NULL
        AND agent_messages.visibility IN ('conversation', 'working_trace')
        AND agent_messages.parts LIKE '%"type":"file"%'${cursor}
       ORDER BY created_at ASC, id ASC`,
    params: [threadId, threadId, ...cursorParams]
  }
}

/** SQL for one bounded page of user-authored conversation messages. */
export function buildLoadUserMessagesPageSql(
  threadId: string,
  after: ThreadMessageCursor | undefined
): { sql: string; params: unknown[] } {
  const params: unknown[] = [threadId]
  const cursor = afterCursor(after)
  if (after) params.push(after.createdAt, after.createdAt, after.id)
  return {
    sql: `SELECT id, parts, created_at FROM agent_messages
      WHERE thread_id = ? AND session_id IS NULL AND role = 'user'
        AND visibility IN ('conversation', 'working_trace')${cursor}
      ORDER BY created_at ASC, id ASC`,
    params
  }
}

/** SQL for one bounded page of a child-agent (subagent) transcript. */
export function buildLoadSessionPageSql(
  threadId: string,
  sessionId: string,
  after: ThreadMessageCursor | undefined
): { sql: string; params: unknown[] } {
  const params: unknown[] = [threadId, sessionId]
  const cursor = afterCursor(after)
  if (after) params.push(after.createdAt, after.createdAt, after.id)
  return {
    sql: `SELECT ${MESSAGE_READ_COLUMNS} FROM agent_messages WHERE thread_id = ? AND session_id = ?${cursor}
      ORDER BY created_at ASC, id ASC`,
    params
  }
}

/** SQL for every child-agent (subagent) turn of a thread that reported usage.
 *
 * Deliberately narrow: usage accounting reads a handful of columns, so this
 * projection never transfers message parts. Turns the harness reported no usage
 * for are excluded rather than recorded as zero, so silence stays
 * distinguishable from a genuinely free turn.
 */
export function buildLoadThreadSubagentUsageSql(threadId: string): {
  sql: string
  params: unknown[]
} {
  return {
    sql: `SELECT id, role, harness_id, provider_id, model_id, thinking_level, account_id,
      cost, tokens_json, normalized_usage_json, created_at, completed_at, error
      FROM agent_messages
      WHERE thread_id = ? AND session_id IS NOT NULL AND role = 'assistant'
        AND tokens_total > 0
      ORDER BY created_at ASC, id ASC`,
    params: [threadId]
  }
}

/** Decode one narrow usage-projection row into the accounting subset. */
export function decodeUsageBearingRow(row: Record<string, unknown>): UsageBearingMessage {
  const text = (key: string): string | undefined => {
    const value = row[key]
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }
  const number = (key: string): number | undefined => {
    const value = row[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }
  const json = (key: string): unknown => {
    const raw = row[key]
    if (typeof raw !== 'string' || raw.length === 0) return undefined
    try {
      return JSON.parse(raw) as unknown
    } catch {
      return undefined
    }
  }
  const tokens = json('tokens_json')
  const normalizedUsage = json('normalized_usage_json')
  const createdAt = number('created_at') ?? 0
  const completedAt = number('completed_at')
  const cost = number('cost')
  const error = text('error')
  const harnessId = text('harness_id')
  const providerId = text('provider_id')
  const modelId = text('model_id')
  const accountId = text('account_id')
  const thinkingLevel = text('thinking_level')
  return {
    id: typeof row['id'] === 'string' ? row['id'] : '',
    role: row['role'] === 'assistant' ? 'assistant' : 'user',
    createdAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(cost !== undefined ? { cost } : {}),
    ...(tokens !== undefined ? { tokens: tokens as AgentTokenUsage } : {}),
    ...(normalizedUsage !== undefined
      ? { normalizedUsage: normalizedUsage as NormalizedUsage }
      : {}),
    ...(error !== undefined ? { error } : {}),
    ...(harnessId !== undefined ? { harnessId } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel: thinkingLevel as ThinkingLevel } : {})
  }
}

/** Atomic replace of a child-agent transcript: delete session + upsert all. */
export function buildSaveSubagentStatements(
  threadId: string,
  sessionId: string,
  messages: AgentMessage[]
): Array<{ sql: string; params: unknown[] }> {
  const statements: Array<{ sql: string; params: unknown[] }> = [
    {
      sql: 'DELETE FROM agent_messages WHERE thread_id = ? AND session_id = ?',
      params: [threadId, sessionId]
    }
  ]
  for (const message of messages) {
    statements.push(encodeWriteStatement(encodeAgentMessage(message, threadId, sessionId)))
  }
  return statements
}

/**
 * SQL for one bounded page (newest first, cursor-based), no LIMIT.
 *
 * `inheritsHistory` is the caller's indexed answer to "does this thread own a
 * fork checkpoint" (see `AgentMessageRepo.inheritsHistory`). It decides between
 * the lineage shape, which is the only correct read for a fork, and the plain
 * threaded read, which is the only fast one everywhere else.
 *
 * `ownSession` names the thread's own harness session and the page limit. A
 * pawn runs on a thread of its own, and its conversation is captured under
 * that session id (the spawner's card reads it by session), so the thread's
 * own page would otherwise hold none of it: the fast open came back empty and
 * the screen fell back to re-parsing the whole harness session. Its own
 * session's rows are this thread's conversation, so they join the page. Each
 * arm stays index-ordered and is capped on its own, so the union never
 * materializes a whole session to answer one page.
 */
export function buildLoadPageSql(
  threadId: string,
  before: ThreadMessageCursor | undefined,
  inheritsHistory: boolean,
  ownSession?: { id: string; limit: number }
): { sql: string; params: unknown[] } {
  const cursor = before ? ` AND (created_at < ? OR (created_at = ? AND id < ?))` : ''
  const cursorParams: unknown[] = before ? [before.createdAt, before.createdAt, before.id] : []
  // The WITH clause only parses at the head of a statement, so it is emitted
  // once in front of the whole read and the arms below stay plain SELECTs.
  const lineagePrefix = inheritsHistory ? `${MESSAGE_LINEAGE_CTE} ` : ''
  const parentArm = inheritsHistory
    ? `SELECT ${MESSAGE_READ_COLUMNS_JOINED} ${MESSAGE_LINEAGE_FROM}
         AND session_id IS NULL
         AND visibility IN ('conversation', 'working_trace')${cursor}`
    : `SELECT ${MESSAGE_READ_COLUMNS} FROM agent_messages
         WHERE session_id IS NULL
           AND visibility IN ('conversation', 'working_trace')
           AND ${MESSAGE_OWN_ROWS}${cursor}`
  const parentParams: unknown[] = inheritsHistory
    ? [threadId, threadId, ...cursorParams]
    : [threadId, ...cursorParams]
  if (!ownSession) {
    return {
      sql: `${lineagePrefix}${parentArm} ORDER BY created_at DESC, id DESC`,
      params: parentParams
    }
  }
  // One extra row per arm, so the caller can still tell that an arm has older
  // rows when the page itself is exactly full.
  const armLimit = ownSession.limit + 1
  const ownArm = `SELECT ${MESSAGE_READ_COLUMNS} FROM agent_messages
     WHERE thread_id = ? AND session_id = ?
       AND visibility IN ('conversation', 'working_trace', 'subagent_trace')${cursor}
     ORDER BY created_at DESC, id DESC`
  return {
    sql: `${lineagePrefix}SELECT ${MESSAGE_READ_COLUMNS} FROM (
        SELECT * FROM (${parentArm} ORDER BY created_at DESC, id DESC LIMIT ?)
        UNION ALL
        SELECT * FROM (${ownArm} LIMIT ?)
      ) ORDER BY created_at DESC, id DESC`,
    params: [...parentParams, armLimit, threadId, ownSession.id, ...cursorParams, armLimit]
  }
}
