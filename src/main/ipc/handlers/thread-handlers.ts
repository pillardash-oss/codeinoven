import { unarchivedThreadSql } from '../../../lib/archives'
import { trustedIpcMain as ipcMain } from '../trusted-ipc-main'
import { join } from 'path'
import { Logger } from '../../system/logger'
import { withoutTransportPartsInPage } from '../../chat/chat-engine/chat-engine-message-merge'
import { sendToRenderer } from '../renderer-delivery'
import { settleThreadBranch } from '../../chat/thread-branch-service'
import { threadScratchDirectory } from '../../../lib/thread-storage-paths'
import {
  broadcastThreadDeleted,
  broadcastThreadOperationError,
  broadcastThreadUpdate
} from '../../chat/thread-events'
import {
  validateBoundedInteger,
  validateBoundedString,
  validateBoolean,
  validateCreateThreadInput,
  validateEntityId,
  validateThreadUpdateInput
} from '../ipc-validation'
import { isRecord, requireString } from './shared'
import { ScopeSwapRefusal } from '../../../lib/thread-scope-swap'
import type { Thread, ThreadMessageCursor } from '../../../lib/types'
import type { IpcHandlerContext } from './context'

export function registerThreadHandlers(ctx: IpcHandlerContext): void {
  const {
    database,
    options,
    projectManager,
    threadCreation,
    threadDeletion,
    threadManager,
    branchBackfillDeps,
    cancelThreadFollowUps,
    waitForThreadReady
  } = ctx

  ipcMain.handle('thread:create', async (_, input: unknown) => {
    const validated = validateCreateThreadInput(input)
    // Optimistic create: the thread object (with its stable id) is returned
    // immediately while persistence, lazy capacity eviction, and branch
    // detection finalize in the background. Only the send path awaits
    // `threadCreation.awaitReady`, so a message sent in this window renders
    // instantly and is queued behind the finalization before reaching the
    // harness   thread creation never waits on the database, and neither does
    // typing, reading, or switching threads.
    const { thread, finalize } = threadManager.prepareCreateThread(validated, {
      deferEviction: true,
      onEviction: (outcome) => {
        // Room was made, but a thread that could not be deleted is always worth
        // auditing: it is the difference between the bucket sitting at its bound
        // and the project quietly growing past it.
        if (outcome.failedIds.length === 0) return
        Logger.error(
          outcome.evictedId === undefined
            ? 'Thread capacity eviction failed'
            : 'Thread capacity eviction skipped a thread it could not delete',
          {
            threadId: thread.id,
            evictedId: outcome.evictedId,
            failedIds: outcome.failedIds.join(','),
            error: String(outcome.error)
          }
        )
      }
    })
    // The renderer opens this thread on the click, not on this response, so its
    // first thread-scoped read can arrive before the row exists. Reserve the
    // readiness gate here   before the awaited ownership check below   so those
    // reads wait for persistence instead of failing on a missing row.
    threadCreation.reserve(thread.id)
    // The project is the thread's only owner: reject an optimistic create for a
    // project that no longer exists here, instead of returning a thread whose
    // row can never persist. Without this, a stale renderer list (a project
    // deleted in another view) produces a phantom thread that reads as broken
    // everywhere it is opened.
    try {
      const owner = await projectManager.getProject(validated.projectId)
      if (!owner) throw new Error(`Project not found: ${validated.projectId}`)
    } catch (error) {
      // The row will never exist. Close the reserved gate so readers stop
      // waiting and report the real cause rather than a missing-row scope error.
      threadCreation.abandon(thread.id)
      throw error
    }
    threadCreation.begin(
      thread.id,
      async () => {
        await finalize()
        // Broadcast immediately so the new thread opens instantly   the git
        // branch settles through a detached task below and arrives via a later
        // broadcast, never blocking typing, voice, or "Loading conversation...".
        broadcastThreadUpdate(thread)
      },
      () => {
        broadcastThreadDeleted(thread)
        broadcastThreadOperationError(
          'The new thread could not be saved and was removed.',
          thread.projectId,
          thread.id
        )
      }
    )
    threadCreation.beginDetached(thread.id, async (aborted) => {
      if (aborted) return
      settleThreadBranch(branchBackfillDeps, thread)
    })
    return thread
  })
  if (!options.hydrationHandlersRegistered) {
    // The renderer already holds the optimistic thread object, so this is not
    // on the initial paint path. Wait only when this exact thread is still
    // being finalized so background hydration never races durable ownership.
    // A thread whose creation-time settle never completed (restart or a
    // transient git failure) heals lazily on its next open   off this read's
    // critical path, deduped while in flight.
    ipcMain.handle('thread:get', async (_, projectId: string, threadId: string) => {
      const visible = await ctx.database.queryViaWorker(
        `SELECT id FROM threads WHERE id = ? AND project_id = ? AND ${unarchivedThreadSql()}`,
        [threadId, projectId],
        1
      )
      if (!visible.ok || visible.rows.length === 0) return null
      const ids = await waitForThreadReady(projectId, threadId)
      const thread = await threadManager.getThread(ids.projectId, ids.threadId)
      if (thread) settleThreadBranch(branchBackfillDeps, thread)
      return thread
    })
  }
  /**
   * One aggregate read for opening a thread.
   *
   * A mount needs the row, its pending permissions, its pending questions, its
   * unresolved image-descriptor cards, and the live session status, and it used
   * to ask five channels for them   each one a job on the shared database
   * worker that re-read the same thread row. This answers all of it from a
   * single row read. The individual channels keep their own behaviour; this is
   * an aggregate on top, so a failure here is safe: the renderer falls back to
   * them and opens the thread exactly as it did before.
   */
  ipcMain.handle('thread:openDigest', async (_, rawProjectId: unknown, rawThreadId: unknown) => {
    const projectId = validateEntityId(rawProjectId, 'Project ID')
    const threadId = validateEntityId(rawThreadId, 'Thread ID')
    const chatEngine = ctx.chatEngine
    if (!chatEngine?.readOpenDigest) {
      // A handler set without the chat engine (a bare boot) has no live session
      // state to report, so the renderer's fallback is the honest answer. It
      // must not be mistaken for an empty digest, which would tell the mount a
      // working thread is idle.
      throw new Error('The thread open digest is unavailable.')
    }
    const digest = await chatEngine.readOpenDigest(projectId, threadId)
    // The one read `thread:get` did that is not data: a thread whose creation-time
    // branch settle never completed heals on its next open. Kept off the
    // response path, exactly as it was there.
    if (digest.thread) settleThreadBranch(branchBackfillDeps, digest.thread)
    return digest
  })
  ipcMain.handle('thread:list', (_, projectId: string) => threadManager.listThreads(projectId))
  ipcMain.handle('thread:listAll', () => threadManager.listAllThreads())
  if (!options.hydrationHandlersRegistered) {
    // Bounded hydration query: archived rows never cross IPC and the payload
    // is capped, with the selected project ordered first so the
    // visible workspace renders before the rest of the workspace data.
    ipcMain.handle('thread:listRecent', async (_, rawOptions: unknown) => {
      const options = isRecord(rawOptions) ? rawOptions : {}
      const projectId =
        options.projectId === undefined
          ? undefined
          : validateEntityId(options.projectId, 'Project ID')
      const limit = validateBoundedInteger(options.limit ?? 100, 'Thread list limit', 1, 500)
      const offset = validateBoundedInteger(options.offset ?? 0, 'Thread list offset', 0, 100_000)
      // The Threads view is the projects surface: its bounded window and its
      // paged history read real project threads only, so neither can bring back
      // a chats, assistant, or browser row for the view to filter out.
      const threads = await threadManager.listProjectThreadsForSidebar({
        includeArchived: false,
        limit,
        offset,
        order: 'activity'
      })
      if (!projectId) return threads
      const preferred: Thread[] = []
      const rest: Thread[] = []
      for (const thread of threads) {
        ;(thread.projectId === projectId ? preferred : rest).push(thread)
      }
      return [...preferred, ...rest]
    })
    // The Threads view's guarantee set: pinned rows, non-done rows, and every
    // row of a pinned-like scope, independent of the recency window. Mirrors the
    // `thread:listRecent` fallback for a process without the hydration surface.
    ipcMain.handle('thread:listAlwaysVisible', () => threadManager.listAlwaysVisibleThreads())
  }
  // Older active tasks are deliberately opt-in and never participate in
  // initial renderer hydration.
  ipcMain.handle('thread:listHistoryPage', async (_, rawOptions: unknown) => {
    const options = isRecord(rawOptions) ? rawOptions : {}
    const projectId =
      options.projectId === undefined
        ? undefined
        : validateEntityId(options.projectId, 'Project ID')
    const limit = validateBoundedInteger(options.limit ?? 50, 'History page limit', 1, 100)
    const offset = validateBoundedInteger(options.offset ?? 0, 'History page offset', 0, 100_000)
    const threads = await threadManager.listProjectThreadsForSidebar({
      includeArchived: false,
      limit,
      offset,
      order: 'activity'
    })
    return projectId ? threads.filter((thread) => thread.projectId === projectId) : threads
  })
  ipcMain.handle('threads:search', (event, query: unknown, options?: unknown) => {
    const safeQuery = requireString(query, 'Search query')
    const safeOptions: {
      projectId?: string
      limit?: number
      family?: 'projects' | 'chats' | 'assistant'
      assistantId?: string
      semantic?: boolean
      requestId?: number
    } = {}
    if (options !== undefined) {
      if (!isRecord(options)) throw new TypeError('Search options must be an object')
      if (options.projectId !== undefined) {
        safeOptions.projectId = validateEntityId(options.projectId, 'Project ID')
      }
      if (options.limit !== undefined) {
        safeOptions.limit = validateBoundedInteger(options.limit, 'Search limit', 1, 100)
      }
      if (options.family !== undefined) {
        if (
          options.family !== 'projects' &&
          options.family !== 'chats' &&
          options.family !== 'assistant'
        ) {
          throw new TypeError('Search family must be projects, chats, or assistant')
        }
        safeOptions.family = options.family
      }
      if (options.assistantId !== undefined) {
        safeOptions.assistantId = validateEntityId(options.assistantId, 'Assistant ID')
      }
      if (options.semantic !== undefined) {
        if (typeof options.semantic !== 'boolean') {
          throw new TypeError('Search semantic flag must be a boolean')
        }
        safeOptions.semantic = options.semantic
      }
      if (options.requestId !== undefined) {
        safeOptions.requestId = validateBoundedInteger(
          options.requestId,
          'Search request id',
          0,
          2_147_483_647
        )
      }
    }
    const { semantic = false, requestId = 0, ...searchOptions } = safeOptions
    // The spotlight's thread search is the only semantic consumer. Its keyword
    // answer resolves now; the merged hybrid ranking is pushed to the window that
    // asked once the local model has answered, so no interactive surface waits on
    // a model load to show rows.
    if (!semantic) return threadManager.searchThreads(safeQuery, searchOptions)
    const sender = event.sender
    return threadManager.searchThreadsWithDeferredIntent(safeQuery, searchOptions, (results) => {
      sendToRenderer(sender, 'threads:searchIntent', { query: safeQuery, requestId, results })
    })
  })
  if (!options.hydrationHandlersRegistered) {
    // Mirror-only transcript reads   fast disk access, never touches a harness
    // driver. Hydration registers these before the renderer's first document
    // so a conversation page never waits for optional feature services.
    ipcMain.handle(
      'thread:loadMessages',
      async (_, projectId: unknown, threadId: unknown, before?: unknown, limit: unknown = 40) => {
        let safeBefore: ThreadMessageCursor | undefined
        if (before !== undefined) {
          if (!isRecord(before)) throw new TypeError('Message cursor must be an object')
          safeBefore = {
            createdAt: validateBoundedInteger(
              before.createdAt,
              'Message cursor timestamp',
              0,
              Number.MAX_SAFE_INTEGER
            ),
            id: validateBoundedString(before.id, 'Message cursor ID', 1, 512)
          }
        }
        const safeProjectId = validateEntityId(projectId, 'Project ID')
        const safeThreadId = validateEntityId(threadId, 'Thread ID')
        return withoutTransportPartsInPage(
          await threadManager.loadMessagePage(
            safeProjectId,
            safeThreadId,
            safeBefore,
            validateBoundedInteger(limit, 'Message page limit', 1, 100)
          )
        )
      }
    )
    // Mirror-only centered transcript read for quick jumps to arbitrary messages.
    ipcMain.handle(
      'thread:loadMessagesAround',
      (_, projectId: unknown, threadId: unknown, anchorId: unknown, limit: unknown = 40) =>
        threadManager.loadMessagePageAround(
          validateEntityId(projectId, 'Project ID'),
          validateEntityId(threadId, 'Thread ID'),
          validateBoundedString(anchorId, 'Message ID', 1, 512),
          validateBoundedInteger(limit, 'Message page limit', 1, 100)
        )
    )
    // Lightweight full user-message history for the header quick-jump list.
    ipcMain.handle('thread:loadUserMessages', async (_, projectId: unknown, threadId: unknown) => {
      const safeProjectId = validateEntityId(projectId, 'Project ID')
      const safeThreadId = validateEntityId(threadId, 'Thread ID')
      return threadManager.loadUserMessages(safeProjectId, safeThreadId)
    })
    // Every attachment across the whole thread, for fullscreen next/prev.
    ipcMain.handle('thread:listAttachments', async (_, projectId: unknown, threadId: unknown) => {
      const safeProjectId = validateEntityId(projectId, 'Project ID')
      const safeThreadId = validateEntityId(threadId, 'Thread ID')
      return threadManager.listAttachments(safeProjectId, safeThreadId)
    })
  }
  // Export the conversation transcript as Markdown, off the main thread.
  ipcMain.handle(
    'thread:exportTranscript',
    async (_, projectId: unknown, threadId: unknown, rawOptions: unknown) => {
      const safeProjectId = validateEntityId(projectId, 'Project ID')
      const safeThreadId = validateEntityId(threadId, 'Thread ID')
      const thread = await threadManager.getThread(safeProjectId, safeThreadId)
      if (!thread) throw new Error('Thread not found')
      const includeTrace = isRecord(rawOptions)
        ? validateBoolean(rawOptions.includeTrace, 'Include working trace')
        : false

      const project = await projectManager.getProject(safeProjectId)
      const isProject = project?.source === 'local' && Boolean(project.path)
      // One resolver names the scratch pad of every conversation kind: a project
      // thread's repo `.cio/tmp`, an inbox chat's `chats-cwd/<threadId>/.cio/tmp`,
      // an assistant task's `assistant-cwd/<assistantId ?? threadId>/.cio/tmp`,
      // and a browser tab's `browser-cwd/<threadId>/.cio/tmp`.
      const scratchDirectory = threadScratchDirectory(project ?? null, {
        projectId: safeProjectId,
        threadId: safeThreadId,
        assistantId: thread.assistantId
      })
      const destinationDirectory = join(scratchDirectory, 'transcripts')

      const slug =
        thread.title
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/gu, '-')
          .replace(/^-+|-+$/gu, '')
          .slice(0, 48) || 'conversation'
      const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)
      const destinationPath = join(destinationDirectory, `transcript-${slug}-${stamp}.md`)

      const outcome = await database.exportTranscriptViaWorker(
        safeThreadId,
        includeTrace,
        destinationPath
      )
      if (!outcome.ok || !outcome.path) {
        throw new Error(outcome.error ?? 'The transcript could not be exported')
      }
      return { path: outcome.path, location: isProject ? 'project' : 'chat' }
    }
  )
  ipcMain.handle('thread:update', (_, projectId: string, threadId: string, input) =>
    threadManager.updateThread(
      validateEntityId(projectId, 'Project ID'),
      validateEntityId(threadId, 'Thread ID'),
      validateThreadUpdateInput(input)
    )
  )
  ipcMain.handle(
    'thread:moveScope',
    async (_, projectId: unknown, threadId: unknown, scopeBucketId: unknown) => {
      const validProjectId = validateEntityId(projectId, 'Project ID')
      const validThreadId = validateEntityId(threadId, 'Thread ID')
      const validBucketId = validateEntityId(scopeBucketId, 'Scope bucket ID')
      try {
        const thread = await threadManager.updateThread(validProjectId, validThreadId, {
          scopeBucketId: validBucketId
        })
        // A move re-derives the thread's compatibility root from the destination
        // scope, which forgets the branch of the checkout it left (a managed
        // scope keeps its own worktree branch). Settle the destination's branch
        // now so every surface reading the row never keeps showing the previous
        // scope's branch.
        settleThreadBranch(branchBackfillDeps, thread)
        return { ok: true, thread }
      } catch (error) {
        // A refusal is feedback the renderer toasts, so it travels as data: a
        // rejected handler would put an expected sentence in the main log for
        // every drop the user makes on an impossible target. Anything else is a
        // real failure and still rejects.
        if (error instanceof ScopeSwapRefusal) return { ok: false, refusal: error.message }
        throw error
      }
    }
  )
  ipcMain.handle('thread:delete', (_, projectId: unknown, threadId: unknown) => {
    const validProjectId = validateEntityId(projectId, 'Project ID')
    const validThreadId = validateEntityId(threadId, 'Thread ID')
    // A wake armed on this thread has nowhere to go once it is gone.
    cancelThreadFollowUps?.(validThreadId)
    threadDeletion.begin(
      validProjectId,
      validThreadId,
      () => threadManager.deleteThread(validProjectId, validThreadId),
      () => {
        void threadManager.getThreadViaWorker(validProjectId, validThreadId).then((thread) => {
          if (thread) {
            broadcastThreadUpdate(thread)
            broadcastThreadOperationError(
              'The thread cleanup failed. The thread has been restored.',
              validProjectId,
              validThreadId
            )
            return
          }
          broadcastThreadOperationError(
            'The thread was deleted, but some background cleanup did not finish.',
            validProjectId,
            validThreadId
          )
          // The row is gone from the database, so the thread is deleted as far as
          // every renderer is concerned   only its disk artifacts survived. The
          // failing cleanup must not leave a phantom sidebar row behind (the
          // branch above only restores a row that still exists).
          broadcastThreadDeleted({ projectId: validProjectId, id: validThreadId })
        })
      }
    )
  })
}
