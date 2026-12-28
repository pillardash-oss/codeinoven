import type {
  AgentSessionStatus,
  Checklist,
  ChecklistItem,
  CreateThreadInput,
  ForeignRunNotice,
  HarnessUsage,
  HistoryEntry,
  HistoryRole,
  ImageDescriptorErrorRequest,
  Plan,
  PendingAgentQuestionRequest,
  PermissionRequest,
  ScopeSlice,
  TaskManagerSnapshot,
  Thread,
  ThreadAttachmentSummary,
  ThreadContextUsage,
  ThreadMessageCursor,
  ThreadMessagePage,
  ThreadScopeMoveResult,
  ThreadSettings,
  ThreadStatus,
  ThreadTransferResult,
  TurnCheckpointFileDiff,
  TurnCheckpointSummary,
  UsageEfficiencyKpis,
  UserMessageSummary
} from '../types'
import type { ThreadSettledOutcome } from '../thread-status-policy'
import type { Contract } from './contract-helpers'

/**
 * The thread a fork was copied from, resolved for the renderer.
 *
 * A fork records its parent in its own branch metadata, so this is the one read
 * that lets any surface show that parent the way an attached thread is shown: by
 * project, id and title. Null when the thread was not forked, or when the parent
 * no longer exists.
 */
export interface ForkOriginReference {
  parentProjectId: string
  parentThreadId: string
  parentTitle: string
}

/**
 * One part of the open digest a caller may have to read from its own channel.
 *
 * The aggregate is an optimisation over channels that still work. When one part
 * cannot be answered (a harness probe that failed, a database hiccup) the rest
 * of the digest is still true and only that part is named here, so the caller
 * re-reads exactly the channel it used before instead of throwing the whole
 * answer away and paying for all five reads again.
 */
export type ThreadOpenDigestPart =
  'thread' | 'permissions' | 'questions' | 'imageDescriptorErrors' | 'sessionStatus'

/**
 * Everything a thread open needs, answered in one round trip.
 *
 * A mount used to ask five separate channels for the same conversation, and
 * every one of them re-read the thread row through the single database worker
 * just to decide where its answer came from. One read now carries all of it:
 * the row (the same value `thread:get` answers), the pending permission queue,
 * the pending question queue, the unresolved image-descriptor cards, and the
 * live agent session status. The parts keep the exact shapes their own channels
 * answer, so a caller never translates between them.
 *
 * `thread` is null when the thread is not visible here (an archived or foreign
 * row), exactly like `thread:get`, and the other parts then answer the same way
 * their channels do for a thread with no row: registered permission cards still
 * list (they key off the request scope, not the row), while questions and the
 * session status are empty.
 */
export interface ThreadOpenDigest {
  thread: Thread | null
  permissions: PermissionRequest[]
  questions: PendingAgentQuestionRequest[]
  imageDescriptorErrors: ImageDescriptorErrorRequest[]
  sessionStatus: AgentSessionStatus | null
  /** Parts this answer could not carry; read those from their own channel. */
  failures: ThreadOpenDigestPart[]
}

export const invokeThreadContract = {
  'taskManager:list': {} as Contract<[], TaskManagerSnapshot>,
  'taskManager:killProcess': {} as Contract<[pid: number, force: boolean], void>,
  'taskManager:stopService': {} as Contract<[id: string], void>,
  'temporary-chat:convertToThread': {} as Contract<
    [
      projectId: string,
      threadId: string,
      temporaryChatId: string,
      settings: ThreadSettings,
      title?: string
    ],
    Thread
  >,
  /**
   * A side chat attached to the conversation it was opened from: the durable
   * worker thread that now holds its transcript.
   */
  'temporary-chat:attachToThread': {} as Contract<
    [
      projectId: string,
      threadId: string,
      temporaryChatId: string,
      settings: ThreadSettings,
      title?: string
    ],
    Thread
  >,
  'checklist:generate': {} as Contract<
    [projectId: string, threadId: string, planContent: string],
    Checklist
  >,
  'checklist:get': {} as Contract<[projectId: string, threadId: string], Checklist | null>,
  'checklist:updateItem': {} as Contract<
    [
      projectId: string,
      threadId: string,
      itemId: string,
      status: ChecklistItem['status'],
      evidence?: string
    ],
    Checklist | null
  >,
  // `limit` is the newest window of checkpoints to read, not a page: a card is
  // drawn only for a checkpoint anchored to a message the transcript holds, so a
  // caller can only use the newest window and the main process clamps it.
  'checkpoint:list': {} as Contract<
    [projectId: string, threadId: string, limit?: number],
    TurnCheckpointSummary[]
  >,
  'checkpoint:activeSummary': {} as Contract<
    [projectId: string, threadId: string],
    TurnCheckpointSummary | null
  >,
  'checkpoint:latestSummary': {} as Contract<
    [projectId: string, threadId: string],
    TurnCheckpointSummary | null
  >,
  'checkpoint:liveDiff': {} as Contract<
    [projectId: string, threadId: string, checkpointId: string, path: string],
    TurnCheckpointFileDiff
  >,
  'checkpoint:diff': {} as Contract<
    [projectId: string, threadId: string, checkpointId: string, path: string],
    TurnCheckpointFileDiff
  >,
  'checkpoint:rollback': {} as Contract<
    [projectId: string, threadId: string, checkpointId: string],
    TurnCheckpointSummary[]
  >,
  'checkpoint:rollbackPaths': {} as Contract<
    [projectId: string, threadId: string, checkpointId: string, paths: string[]],
    TurnCheckpointSummary[]
  >,
  'checkpoint:redoPaths': {} as Contract<
    [projectId: string, threadId: string, checkpointId: string, paths: string[]],
    TurnCheckpointSummary[]
  >,
  'history:search': {} as Contract<
    [query: string, projectId?: string, limit?: number],
    HistoryEntry[]
  >,
  'threads:search': {} as Contract<
    [
      query: string,
      options?: {
        projectId?: string
        limit?: number
        family?: 'projects' | 'chats' | 'assistant'
        assistantId?: string
        /**
         * Rank with the local embedding model. The spotlight's own thread search
         * is the only caller that sets this; the panels' search buttons leave it
         * off and always get keyword results.
         */
        semantic?: boolean
        /** The spotlight request this search belongs to, echoed on
         *  `threads:searchIntent` so a deferred answer can be matched to it. */
        requestId?: number
      }
    ],
    import('../types').ThreadSearchResult[]
  >,
  'history:append': {} as Contract<
    [
      projectId: string,
      threadId: string,
      role: HistoryRole,
      content: string,
      metadata?: HistoryEntry['metadata']
    ],
    HistoryEntry
  >,
  'history:load': {} as Contract<
    [projectId: string, threadId: string, limit?: number],
    HistoryEntry[]
  >,
  'plan:approve': {} as Contract<[projectId: string, threadId: string], Plan | null>,
  'plan:get': {} as Contract<[projectId: string, threadId: string], Plan | null>,
  'plan:save': {} as Contract<[projectId: string, threadId: string, content: string], Plan>,
  'thread:create': {} as Contract<[input: CreateThreadInput], Thread>,
  'thread:delete': {} as Contract<[projectId: string, threadId: string], void>,
  'thread:dismissSpecReview': {} as Contract<
    [projectId: string, threadId: string, specId: string, specVersion: number],
    Thread
  >,
  'thread:fork': {} as Contract<
    [
      projectId: string,
      threadId: string,
      title: string,
      checkpointId?: string,
      messageId?: string,
      targetProjectId?: string
    ],
    Thread
  >,
  'thread:forkOrigin': {} as Contract<
    [projectId: string, threadId: string],
    ForkOriginReference | null
  >,
  'thread:get': {} as Contract<[projectId: string, threadId: string], Thread | null>,
  /**
   * The aggregate a thread mount reads instead of `thread:get` plus the
   * permission, question, image-descriptor, and session-status channels.
   */
  'thread:openDigest': {} as Contract<[projectId: string, threadId: string], ThreadOpenDigest>,
  'thread:list': {} as Contract<[projectId: string], Thread[]>,
  'thread:listAll': {} as Contract<[], Thread[]>,
  /**
   * Bounded task listing for startup hydration. Never crosses the full task
   * history over IPC.
   * `projectId` (when given) is ordered first so the selected project's recent
   * active threads render before anything else.
   */
  'thread:listRecent': {} as Contract<
    [options: { projectId?: string; limit?: number; offset?: number }],
    Thread[]
  >,
  /**
   * Threads a Threads view must show whatever the bounded recency window pulls:
   * pinned rows, rows in a status the view ranks above done, and every row of a
   * pinned-like scope.
   */
  'thread:listAlwaysVisible': {} as Contract<[], Thread[]>,
  /** Paged history for an explicit older-task request. */
  'thread:listHistoryPage': {} as Contract<
    [options: { projectId?: string; limit?: number; offset?: number }],
    Thread[]
  >,
  /**
   * Bounded per-project recent threads for first-paint hydration: at most
   * `RECENT_THREADS_PER_PROJECT` per project, with the inbox (Chats) project
   * capped at its configured thread_limit instead.
   */
  'thread:listRecentPerProject': {} as Contract<[], Thread[]>,
  /**
   * Paged threads for one project; the project filter is applied in SQL
   * before the limit so "load more" reaches older rows reliably.
   */
  'thread:listProjectPage': {} as Contract<
    [options: { projectId: string; limit?: number; offset?: number }],
    Thread[]
  >,
  'thread:reorder': {} as Contract<[projectId: string, orderedIds: string[]], Thread[]>,
  'thread:setSortOrder': {} as Contract<
    [projectId: string, threadId: string, sortOrder: number],
    Thread
  >,
  'thread:reorderPinned': {} as Contract<[projectId: string, orderedPinnedIds: string[]], Thread[]>,
  'thread:reorderPinnedGlobal': {} as Contract<[orderedPinnedIds: string[]], Thread[]>,
  'thread:reorderScope': {} as Contract<
    [projectId: string, bucketId: string, slice: ScopeSlice, orderedIds: string[]],
    Thread[]
  >,
  'thread:loadMessages': {} as Contract<
    [projectId: string, threadId: string, before?: ThreadMessageCursor, limit?: number],
    ThreadMessagePage
  >,
  'thread:exportTranscript': {} as Contract<
    [projectId: string, threadId: string, options: import('../types').TranscriptExportOptions],
    import('../types').TranscriptExportResult | null
  >,
  'thread:loadMessagesAround': {} as Contract<
    [projectId: string, threadId: string, anchorId: string, limit: number],
    ThreadMessagePage
  >,
  'thread:loadUserMessages': {} as Contract<
    [projectId: string, threadId: string],
    UserMessageSummary[]
  >,
  'thread:listAttachments': {} as Contract<
    [projectId: string, threadId: string],
    ThreadAttachmentSummary[]
  >,
  'thread:loadStreamParts': {} as Contract<
    [projectId: string, threadId: string, query?: import('../types').TurnStreamPartsQuery],
    | import('../types').TurnStreamPartsPage
    | import('../types').TurnStreamPartsChange
    | import('../types').TurnStreamCompletedTurns
  >,
  'thread:markRead': {} as Contract<[projectId: string, threadId: string], Thread>,
  'thread:markUnread': {} as Contract<[projectId: string, threadId: string], Thread>,
  /** Rewrite a settled thread's outcome (done / unread / error) from the thread menu. */
  'thread:setSettledOutcome': {} as Contract<
    [projectId: string, threadId: string, outcome: ThreadSettledOutcome],
    Thread
  >,
  /** Renderer → main composer draft transitions: the edge-triggered drafting flag. */
  'thread:draftActivity': {} as Contract<
    [projectId: string, threadId: string, drafting: boolean],
    void
  >,
  /** Persist a thread's draft state: edge-triggered drafting flag plus the
   *  debounced (10s-inactive) committed draft content. `draftJson` is null
   *  when the draft was cleared/sent. */
  'thread:setDraftState': {} as Contract<
    [projectId: string, threadId: string, drafting: boolean, draftJson: string | null],
    void
  >,
  /** Every thread currently flagged as drafting in the DB, quota-independent. */
  'thread:listDrafting': {} as Contract<[], Thread[]>,
  'thread:setPinned': {} as Contract<
    [projectId: string, threadId: string, pinned: boolean],
    Thread
  >,
  'thread:setBookmarked': {} as Contract<
    [projectId: string, threadId: string, bookmarked: boolean],
    Thread
  >,
  'thread:setContextUsage': {} as Contract<
    [projectId: string, threadId: string, usage: ThreadContextUsage],
    void
  >,
  'thread:harnessUsage': {} as Contract<[projectId: string, threadId: string], HarnessUsage[]>,
  'thread:efficiencyKpis': {} as Contract<
    [projectId: string, threadId: string],
    UsageEfficiencyKpis
  >,
  'thread:setStatus': {} as Contract<
    [projectId: string, threadId: string, status: ThreadStatus],
    Thread
  >,
  'thread:update': {} as Contract<
    [
      projectId: string,
      threadId: string,
      input: Partial<
        Pick<
          Thread,
          | 'title'
          | 'titleSource'
          | 'providerId'
          | 'workingDirectory'
          | 'boundScope'
          | 'lastActivity'
          | 'read'
          | 'assistantGettingStarted'
        >
      >
    ],
    Thread
  >,
  /**
   * Move a thread into another scope.
   *
   * Its own channel because the move can be refused: a working thread inside an
   * app-managed worktree may not be reassigned while its run lives in that
   * checkout. The refusal comes back as `{ ok: false, refusal }` instead of a
   * rejected invoke, so Electron's handler log never records a sentence the UI
   * is already toasting.
   */
  'thread:moveScope': {} as Contract<
    [projectId: string, threadId: string, scopeBucketId: string],
    ThreadScopeMoveResult
  >,
  'thread:updateSettings': {} as Contract<
    [projectId: string, threadId: string, settings: ThreadSettings],
    Thread
  >,
  /** Enable/disable the independent (spec-less) audit; never inherited by forks. */
  'thread:setIndependentAudit': {} as Contract<
    [projectId: string, threadId: string, enabled: boolean],
    Thread
  >,
  /**
   * Threads another live CodeInOven instance is running right now. Hydration for
   * the push stream: a window that mounts after the last change still learns the
   * current set without polling.
   */
  'thread:listForeignRuns': {} as Contract<[], ForeignRunNotice[]>,
  /**
   * Ask the instance currently running this thread to hand the run over, then
   * resume it here. Resolves once this window owns the turn (or with the reason
   * it could not be moved).
   */
  'thread:transferRun': {} as Contract<[projectId: string, threadId: string], ThreadTransferResult>
}
