import type { Database } from '../../main/database/database'
import {
  AgentMessageRepo,
  type ProviderDeltaSyncResult,
  buildLoadAllPageSql,
  buildLoadByThreadPageSql,
  buildLoadFilePartMessagesPageSql,
  buildLoadPageSql,
  buildLoadSessionPageSql,
  buildLoadUserMessagesPageSql,
  buildSaveMessagesStatements,
  buildSaveSubagentStatements,
  buildLoadThreadSubagentUsageSql,
  decodeUsageBearingRow
} from '../../main/database/repositories/agent-message-repo'
import type {
  AgentMessage,
  ThreadMessageCursor,
  ThreadMessagePage,
  ThreadAttachmentSummary,
  UsageBearingMessage,
  UserMessageSummary
} from '../types'
import { summarizeThreadAttachments } from '../thread-attachments'

/**
 * Told when a durable transcript write changed a thread's mirrored conversation.
 *
 * Main wires this to the cross-instance announcement: two instances share this
 * mirror, neither receives the other's writes, and a sibling window only learns
 * to re-read a thread if the write says so. The report is deliberately not the
 * messages themselves: a consumer re-reads the shared rows, so a lost report
 * costs freshness, never correctness.
 */
export type TranscriptChangeListener = (projectId: string, threadId: string) => void

/**
 * The process-wide change listener, wired once by main.
 *
 * Module scope on purpose: every thread manager the app builds writes through
 * this same store, so one wiring call covers all of them, and the engine layer
 * never has to know how the app announces a change.
 */
let transcriptChangeListener: TranscriptChangeListener | null = null

export function setTranscriptChangeListener(listener: TranscriptChangeListener | null): void {
  transcriptChangeListener = listener
}

/** Report a durable write, never failing the write that produced it. */
function reportTranscriptChanged(projectId: string, threadId: string): void {
  try {
    transcriptChangeListener?.(projectId, threadId)
  } catch {
    // Announcement is advisory; the rows are already written and shared.
  }
}

/**
 * Owns every mirrored-transcript read and write for a thread: the rich
 * conversation, bounded history pages, the user-message jump list, and
 * child-agent transcripts. All heavy reads are cursor-paged through the
 * database worker so no single query is unbounded.
 */
export class ThreadTranscriptStore {
  /** Bounded page size for worker transcript reads. */
  private static readonly TRANSCRIPT_PAGE_SIZE = 1000
  /** Safety cap on the number of cursor pages read through the worker. */
  private static readonly MAX_TRANSCRIPT_PAGES = 100_000
  /** Row cap for the narrow sub-agent usage read (analytics, not display). */
  private static readonly SUBAGENT_USAGE_MAX_ROWS = 20_000

  /**
   * Per-thread cache of the full user-message jump list (keyed by
   * `${projectId}:${threadId}`), populated on first async worker-backed load
   * and busted only when a new user message is applied to that thread or the
   * thread is deleted   repeated menu-opens never re-scan the database.
   */
  private readonly userMessageHistoryCache = new Map<string, UserMessageSummary[]>()

  constructor(
    private readonly db: Database,
    private readonly agentMessageRepo: AgentMessageRepo
  ) {}

  /**
   * Whether a thread's transcript inherits its parent's rows, per thread.
   *
   * A fork reads its own rows plus its ancestors'; every other thread is a plain
   * indexed read by thread id. That choice has to be made on every page read, and
   * it must not be made by asking the fallback repository, whose only way to
   * answer is a synchronous read on the main thread (the one thing a message page
   * may never do). So the answer is one bounded worker probe, kept here: the
   * first page of a thread pays it, every later page and every refresh of the
   * same thread does not.
   *
   * Cached in both directions on purpose. A fork's checkpoint row is written by
   * the fork that creates the thread, before the thread exists for anyone to
   * read, so a cached "no" cannot go stale for a thread that later becomes a
   * fork.
   */
  private readonly parentTranscripts = new Map<string, boolean>()

  /** Most threads whose shape is remembered; the oldest answer goes first. */
  private static readonly PARENT_TRANSCRIPT_CACHE_LIMIT = 200

  private async inheritsHistory(threadId: string): Promise<boolean> {
    const cached = this.parentTranscripts.get(threadId)
    if (cached !== undefined) return cached
    const result = await this.db.queryViaWorker(
      `SELECT 1 AS one FROM thread_checkpoints
        WHERE thread_id = ? AND kind = 'fork' AND parent_thread_id IS NOT NULL
        LIMIT 1`,
      [threadId],
      1
    )
    // A worker that cannot answer is not a reason to hide a fork's history: the
    // lineage shape is the safe answer, and it is unpriced only for a fork.
    const inherits = result.ok ? result.rows.length > 0 : true
    if (this.parentTranscripts.size >= ThreadTranscriptStore.PARENT_TRANSCRIPT_CACHE_LIMIT) {
      const oldest = this.parentTranscripts.keys().next().value
      if (oldest !== undefined) this.parentTranscripts.delete(oldest)
    }
    this.parentTranscripts.set(threadId, inherits)
    return inherits
  }

  private userMessageHistoryCacheKey(projectId: string, threadId: string): string {
    return `${projectId}:${threadId}`
  }

  /** Drop the cached jump list for one thread (new user message or deletion). */
  forgetUserMessages(projectId: string, threadId: string): void {
    this.userMessageHistoryCache.delete(this.userMessageHistoryCacheKey(projectId, threadId))
  }

  /**
   * Persist the mirrored agent conversation (rich messages) for offline access.
   * Runs as one atomic transaction on the worker's connection when available
   * (falls back to the primary connection).
   */
  async saveMessages(projectId: string, threadId: string, messages: AgentMessage[]): Promise<void> {
    // Batch the statements so one huge transcript never materializes a single
    // multi-megabyte transaction payload in memory. Every batch is its own
    // transaction; the delete+upsert sequence below preserves the same
    // end state because the delete always precedes the first upsert batch.
    const BATCH = 16
    for (let offset = 0; offset < Math.max(1, messages.length); offset += BATCH) {
      const statements = buildSaveMessagesStatements(
        threadId,
        messages.slice(offset, offset + BATCH)
      )
      const batch = offset === 0 ? statements : statements.slice(2)
      if (offset > 0) await new Promise<void>((resolve) => setImmediate(resolve))
      const outcome = await this.db.transactionViaWorker(batch)
      if (!outcome.ok) {
        // Fallback: identical batching semantics on the primary connection.
        this.db.transaction(() => {
          for (const statement of batch) {
            this.db.run(statement.sql, ...statement.params)
          }
        })
      }
    }
    reportTranscriptChanged(projectId, threadId)
  }

  /**
   * Add or update mirrored messages without replacing the transcript.
   *
   * Provider retries can finish out of order. Their snapshots must not delete
   * user messages persisted by a newer turn while the older request was in
   * flight.
   *
   * The provider transcript is synchronized incrementally: only new or changed
   * messages are written inside one transaction, keyed by a persisted provider
   * cursor for the thread's current harness session. In production this runs on
   * the database maintenance worker so the reconciliation never blocks the
   * main process; the primary connection is the fallback. Returns the delta
   * outcome.
   */
  async upsertMessages(
    projectId: string,
    threadId: string,
    sessionId: string,
    messages: AgentMessage[]
  ): Promise<ProviderDeltaSyncResult> {
    const result = await this.db.syncProviderDeltasViaWorker(threadId, sessionId, messages)
    if (result.applied > 0 && messages.some((message) => message.role === 'user')) {
      this.forgetUserMessages(projectId, threadId)
    }
    // Only a write that actually changed a row is announced: an unchanged
    // snapshot is the common case during a provider resync, and a sibling
    // re-reading the mirror for it would be pure cost.
    if (result.applied > 0) reportTranscriptChanged(projectId, threadId)
    return result
  }

  /** Look up one recovery record without loading a conversation page. */
  async loadMessageRecord(threadId: string, messageId: string): Promise<AgentMessage | undefined> {
    const result = await this.db.queryMessagesViaWorker(
      'SELECT * FROM agent_messages WHERE thread_id = ? AND id = ?',
      [threadId, messageId],
      1
    )
    if (!result.ok) throw new Error('The transcript worker is unavailable during recovery.')
    return result.messages[0]
  }

  /** Load the mirrored agent conversation, or an empty list when absent. */
  async loadMessages(threadId: string): Promise<AgentMessage[]> {
    const page = await this.pagedAgentMessages((after) => buildLoadByThreadPageSql(threadId, after))
    if (!page.ok)
      return this.agentMessageRepo.loadByThread(threadId, await this.inheritsHistory(threadId))
    return page.messages
  }

  /** Load one bounded page of mirrored conversation history, newest page first. */
  async loadMessagePage(
    threadId: string,
    before: ThreadMessageCursor | undefined,
    limit: number,
    ownSessionId?: string
  ): Promise<ThreadMessagePage> {
    // The fork clause is chosen here, once per thread. It is the difference
    // between a tail page costing an indexed read and costing a scan of every
    // message row in the database (see `buildLoadPageSql`). The thread's own
    // session id joins the page too: a pawn's conversation is captured under
    // it, and without it the fast open of a pawn thread reads nothing.
    const built = buildLoadPageSql(
      threadId,
      before,
      await this.inheritsHistory(threadId),
      ownSessionId ? { id: ownSessionId, limit } : undefined
    )
    const result = await this.db.queryMessagesViaWorker(built.sql, built.params, limit + 1)
    if (result.ok) {
      const hasOlder = result.messages.length > limit
      const pageMessages = hasOlder ? result.messages.slice(0, limit) : result.messages
      return { messages: pageMessages.reverse(), hasOlder }
    }
    return this.agentMessageRepo.loadPageByThread(
      threadId,
      before,
      limit,
      await this.inheritsHistory(threadId)
    )
  }

  /** Load a contiguous mirrored window centered on an arbitrary message id. */
  async loadMessagePageAround(
    threadId: string,
    anchorId: string,
    limit: number
  ): Promise<ThreadMessagePage> {
    return this.loadPageAroundViaWorker(threadId, anchorId, limit)
  }

  /** Load every message file part in a thread, oldest to newest, for navigation. */
  async listAttachments(threadId: string): Promise<ThreadAttachmentSummary[]> {
    const inherits = await this.inheritsHistory(threadId)
    const page = await this.pagedAgentMessages((after) =>
      buildLoadFilePartMessagesPageSql(threadId, after, inherits)
    )
    // An unavailable worker leaves the viewer on the attachments already
    // loaded in the visible messages; it never falls back to a synchronous
    // main-thread read.
    if (!page.ok) return []
    return summarizeThreadAttachments(page.messages)
  }

  /** Load every mirrored user-authored conversation message, oldest to newest. */
  async loadUserMessages(projectId: string, threadId: string): Promise<UserMessageSummary[]> {
    const cacheKey = this.userMessageHistoryCacheKey(projectId, threadId)
    const cached = this.userMessageHistoryCache.get(cacheKey)
    if (cached) return cached
    const page = await this.pagedUserMessages((after) =>
      buildLoadUserMessagesPageSql(threadId, after)
    )
    if (!page.ok) return this.agentMessageRepo.loadUserMessagesByThread(threadId)
    this.userMessageHistoryCache.set(cacheKey, page.messages)
    return page.messages
  }

  /** Load every parent-session record, including hidden transport-only prompts. */
  async loadMessageRecords(threadId: string): Promise<AgentMessage[]> {
    // This runs on every turn (the mirror is merged with the driver's transcript
    // before a send), so the fork clause is chosen here too: a thread that
    // inherits nothing must not pay for the lineage read.
    const inherits = await this.inheritsHistory(threadId)
    const page = await this.pagedAgentMessages(
      (after) => buildLoadAllPageSql(threadId, after, inherits),
      true
    )
    if (!page.ok) return this.agentMessageRepo.loadAllByThread(threadId)
    return page.messages
  }

  /**
   * Persist one provider-neutral child-agent transcript for durable audit.
   * Runs as one atomic worker transaction when available.
   */
  async saveSubagentMessages(
    projectId: string,
    threadId: string,
    sessionId: string,
    messages: AgentMessage[]
  ): Promise<void> {
    const outcome = await this.db.transactionViaWorker(
      buildSaveSubagentStatements(threadId, sessionId, messages)
    )
    if (!outcome.ok) {
      this.db.transaction(() => {
        for (const statement of buildSaveSubagentStatements(threadId, sessionId, messages)) {
          this.db.run(statement.sql, ...statement.params)
        }
      })
    }
    reportTranscriptChanged(projectId, threadId)
  }

  /** Load a mirrored child-agent transcript without contacting the provider. */
  async loadSubagentMessages(threadId: string, sessionId: string): Promise<AgentMessage[]> {
    const page = await this.pagedAgentMessages((after) =>
      buildLoadSessionPageSql(threadId, sessionId, after)
    )
    if (!page.ok) return this.agentMessageRepo.loadBySession(threadId, sessionId)
    return page.messages
  }

  /**
   * Every sub-agent turn of a thread that reported usage, read as a narrow
   * projection through the database worker. Used by usage accounting, which
   * needs a handful of columns per turn and never the message parts.
   */
  async listSubagentUsageMessages(threadId: string): Promise<UsageBearingMessage[]> {
    const built = buildLoadThreadSubagentUsageSql(threadId)
    const result = await this.db.queryViaWorker(
      built.sql,
      built.params,
      ThreadTranscriptStore.SUBAGENT_USAGE_MAX_ROWS
    )
    if (!result.ok) return []
    return result.rows.map((row) => decodeUsageBearingRow(row))
  }

  /**
   * Read the full mirrored conversation by cursor-paging through the worker
   * in bounded chunks, so no single worker query is unbounded (no
   * `maxRows = 0`). Decoding (`parts` JSON parse + oversized-output cap) runs
   * on the worker thread via `queryMessagesViaWorker`, so a legacy row's
   * multi-megabyte tool output is never parsed on the main process. Returns
   * `ok: false` when the worker path is unavailable so the caller can fall back.
   */
  private async pagedAgentMessages(
    buildPage: (after: ThreadMessageCursor | undefined) => { sql: string; params: unknown[] },
    includeTransport = false
  ): Promise<{ ok: true; messages: AgentMessage[] } | { ok: false }> {
    const messages: AgentMessage[] = []
    let after: ThreadMessageCursor | undefined
    for (let page = 0; page < ThreadTranscriptStore.MAX_TRANSCRIPT_PAGES; page++) {
      const built = buildPage(after)
      const result = await this.db.queryMessagesViaWorker(
        built.sql,
        built.params,
        ThreadTranscriptStore.TRANSCRIPT_PAGE_SIZE,
        includeTransport
      )
      if (!result.ok) return { ok: false }
      messages.push(...result.messages)
      if (!result.truncated || result.messages.length === 0) break
      if (result.messages.length < ThreadTranscriptStore.TRANSCRIPT_PAGE_SIZE) break
      const last = result.messages[result.messages.length - 1]
      after = { createdAt: last.createdAt, id: last.id }
    }
    return { ok: true, messages }
  }

  /** Same paging strategy as `pagedAgentMessages`, decoded to lightweight user-message summaries. */
  private async pagedUserMessages(
    buildPage: (after: ThreadMessageCursor | undefined) => { sql: string; params: unknown[] }
  ): Promise<{ ok: true; messages: UserMessageSummary[] } | { ok: false }> {
    const messages: UserMessageSummary[] = []
    let after: ThreadMessageCursor | undefined
    for (let page = 0; page < ThreadTranscriptStore.MAX_TRANSCRIPT_PAGES; page++) {
      const built = buildPage(after)
      const result = await this.db.queryUserMessagesViaWorker(
        built.sql,
        built.params,
        ThreadTranscriptStore.TRANSCRIPT_PAGE_SIZE
      )
      if (!result.ok) return { ok: false }
      messages.push(...result.messages)
      if (!result.truncated || result.messages.length === 0) break
      if (result.messages.length < ThreadTranscriptStore.TRANSCRIPT_PAGE_SIZE) break
      const last = result.messages[result.messages.length - 1]
      after = { createdAt: last.createdAt, id: last.id }
    }
    return { ok: true, messages }
  }

  /** Centered window around a message id, read through bounded worker queries. */
  private async loadPageAroundViaWorker(
    threadId: string,
    anchorId: string,
    limit: number
  ): Promise<ThreadMessagePage> {
    const anchor = await this.db.queryViaWorker(
      'SELECT created_at FROM agent_messages WHERE thread_id = ? AND id = ?',
      [threadId, anchorId],
      1
    )
    if (!anchor.ok || anchor.rows.length === 0) {
      return this.agentMessageRepo.loadPageAroundByThread(threadId, anchorId, limit)
    }
    const anchorCreatedAt = Number(anchor.rows[0].created_at)
    const half = Math.max(1, Math.floor(limit / 2))
    const cursor = (older: boolean): string =>
      older
        ? ` AND (created_at < ? OR (created_at = ? AND id < ?))`
        : ` AND (created_at > ? OR (created_at = ? AND id > ?))`
    const order = (older: boolean): string => (older ? 'DESC, id DESC' : 'ASC, id ASC')
    const older = await this.db.queryMessagesViaWorker(
      `SELECT * FROM agent_messages
       WHERE thread_id = ? AND session_id IS NULL
         AND visibility IN ('conversation','working_trace')${cursor(true)}
       ORDER BY created_at ${order(true)}`,
      [threadId, anchorCreatedAt, anchorCreatedAt, anchorId],
      half + 1
    )
    if (!older.ok) return this.agentMessageRepo.loadPageAroundByThread(threadId, anchorId, limit)
    const newer = await this.db.queryMessagesViaWorker(
      `SELECT * FROM agent_messages
       WHERE thread_id = ? AND session_id IS NULL
         AND visibility IN ('conversation','working_trace')${cursor(false)}
       ORDER BY created_at ${order(false)}`,
      [threadId, anchorCreatedAt, anchorCreatedAt, anchorId],
      half + 1
    )
    if (!newer.ok) return this.agentMessageRepo.loadPageAroundByThread(threadId, anchorId, limit)
    const anchorRow = await this.db.queryMessagesViaWorker(
      'SELECT * FROM agent_messages WHERE thread_id = ? AND id = ?',
      [threadId, anchorId],
      1
    )
    if (!anchorRow.ok)
      return this.agentMessageRepo.loadPageAroundByThread(threadId, anchorId, limit)
    const olderMessages = older.messages
    const newerMessages = newer.messages
    const hasOlder = olderMessages.length > half
    const hasNewer = newerMessages.length > half
    const messages = [
      ...olderMessages.slice(0, half).reverse(),
      ...anchorRow.messages.slice(0, 1),
      ...newerMessages.slice(0, half)
    ]
    return { messages, hasOlder, hasNewer }
  }
}
