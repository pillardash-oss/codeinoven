import { trustedIpcMain as ipcMain } from '../trusted-ipc-main'
import { GLOBAL_BROWSER_PROJECT_ID, isBrowserTabId } from '../../../lib/ipc/browser'
import { broadcastNoteChanged, broadcastThreadUpdate } from '../../chat/thread-events'
import { parseThreadContextUsage } from '../../database/repositories/thread-repo'
import { readForkOrigin } from '../../../lib/engines/thread-manager-fork'
import { messageId } from '../../../lib/id'
import {
  validateBoundedString,
  validateBoolean,
  validateEntityId,
  validateScopeSlice,
  validateSortOrder,
  validateThreadSettledOutcome,
  validateThreadSettings,
  validateThreadStatus
} from '../ipc-validation'
import { requireString, requireVersion, validateStringArray } from './shared'
import { sanitizeCustomSvg } from '../../../lib/custom-svg'
import type { IpcHandlerContext } from './context'

/** Upper bound on one persisted composer draft payload. */
const MAX_DRAFT_JSON_LENGTH = 256 * 1024

export function registerNotesHandlers(ctx: IpcHandlerContext): void {
  const { threadCreation, threadManager, specEngine, repositoryService, noteRepo, chatEngine } = ctx

  const NOTE_BODY_MAX = 100_000
  const STICKY_NOTE_TITLE_MAX = 120
  const STICKY_NOTE_ICON_MAX = 80
  const STICKY_NOTE_SVG_MAX = 40_000
  const STICKY_NOTE_IMAGE_PATH_MAX = 4096

  function validateStickyNoteAppearance(value: unknown) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new TypeError('Sticky note appearance is invalid')
    }
    const record = value as Record<string, unknown>
    const title = validateBoundedString(
      record['title'],
      'Sticky note title',
      1,
      STICKY_NOTE_TITLE_MAX
    ).trim()
    if (title === '') throw new TypeError('Sticky note title cannot be empty')
    const color = validateBoundedString(record['color'], 'Sticky note colour', 7, 7)
    if (!/^#[\da-f]{6}$/iu.test(color)) throw new TypeError('Sticky note colour is invalid')
    const iconType =
      record['iconType'] === null
        ? null
        : validateBoundedString(record['iconType'], 'Sticky note icon', 1, STICKY_NOTE_ICON_MAX)
    if (iconType !== null && !/^[a-z\d-]+$/iu.test(iconType)) {
      throw new TypeError('Sticky note icon is invalid')
    }
    const customSvg =
      record['customSvg'] === null
        ? null
        : sanitizeCustomSvg(
            validateBoundedString(record['customSvg'], 'Sticky note SVG', 1, STICKY_NOTE_SVG_MAX)
          )
    const imagePath =
      record['imagePath'] === null
        ? null
        : validateBoundedString(
            record['imagePath'],
            'Sticky note image path',
            1,
            STICKY_NOTE_IMAGE_PATH_MAX
          )
    return { title, iconType, customSvg, imagePath, color }
  }

  /**
   * Resolve a note's subject. Every project keys a note by a real thread, and
   * the reserved global browser project keys it by a browser tab instead. The
   * renderer passes the tab id in the same `threadId` position, which is what
   * lets one Notes panel and one `note:*` surface serve both subjects.
   */
  function validateNoteSubject(
    projectId: unknown,
    subjectId: unknown
  ): { projectId: string; subjectId: string; browserTab: boolean } {
    const validProjectId = validateEntityId(projectId, 'Project ID')
    if (validProjectId === GLOBAL_BROWSER_PROJECT_ID) {
      if (!isBrowserTabId(subjectId)) throw new TypeError('Browser tab ID is invalid')
      return { projectId: validProjectId, subjectId, browserTab: true }
    }
    return {
      projectId: validProjectId,
      subjectId: validateEntityId(subjectId, 'Thread ID'),
      browserTab: false
    }
  }

  ipcMain.handle('note:save', async (_, projectId: unknown, threadId: unknown, body: unknown) => {
    const subject = validateNoteSubject(projectId, threadId)
    const validBody = validateBoundedString(body, 'Note body', 0, NOTE_BODY_MAX)
    const now = Date.now()
    if (subject.browserTab) {
      const previous = await noteRepo.getForBrowserTabViaWorker(subject.subjectId)
      const note = {
        tabId: subject.subjectId,
        body: validBody,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now
      }
      noteRepo.upsertForBrowserTab(note)
      broadcastNoteChanged(subject.projectId, subject.subjectId, true)
      // Reported in the shape the one Notes panel already reads.
      return {
        threadId: note.tabId,
        body: note.body,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt
      }
    }
    const thread = await threadManager.getThread(subject.projectId, subject.subjectId)
    if (!thread) throw new Error('Thread not found')
    const previous = await noteRepo.getViaWorker(subject.subjectId)
    const note = {
      threadId: subject.subjectId,
      body: validBody,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now
    }
    noteRepo.upsert(note)
    broadcastNoteChanged(subject.projectId, subject.subjectId, true)
    return note
  })
  ipcMain.handle('note:delete', async (_, projectId: unknown, threadId: unknown) => {
    const subject = validateNoteSubject(projectId, threadId)
    if (subject.browserTab) {
      noteRepo.deleteForBrowserTab(subject.subjectId)
      broadcastNoteChanged(subject.projectId, subject.subjectId, false)
      return
    }
    const thread = await threadManager.getThread(subject.projectId, subject.subjectId)
    if (!thread) throw new Error('Thread not found')
    noteRepo.delete(subject.subjectId)
    broadcastNoteChanged(subject.projectId, subject.subjectId, false)
  })
  ipcMain.handle('note:list', async () => {
    const [threadIds, tabIds] = await Promise.all([
      noteRepo.listThreadIdsViaWorker(),
      noteRepo.listBrowserTabIdsViaWorker()
    ])
    return threadIds.concat(tabIds)
  })
  ipcMain.handle('sticky-note:list', () => noteRepo.listStickyNotesViaWorker())
  ipcMain.handle('sticky-note:get', (_, rawId: unknown) =>
    noteRepo.getStickyNoteViaWorker(validateEntityId(rawId, 'Sticky note ID'))
  )
  ipcMain.handle('sticky-note:create', async (_, rawAppearance: unknown) => {
    const appearance = validateStickyNoteAppearance(rawAppearance)
    const now = Date.now()
    const note = {
      id: messageId(),
      ...appearance,
      body: '',
      createdAt: now,
      updatedAt: now
    }
    await noteRepo.createStickyNote(note)
    return note
  })
  ipcMain.handle('sticky-note:update', (_, rawId: unknown, rawAppearance: unknown) => {
    const id = validateEntityId(rawId, 'Sticky note ID')
    const appearance = validateStickyNoteAppearance(rawAppearance)
    noteRepo.updateStickyNoteAppearance(id, appearance, Date.now())
  })
  ipcMain.handle('sticky-note:save', (_, rawId: unknown, rawBody: unknown) => {
    const id = validateEntityId(rawId, 'Sticky note ID')
    const body = validateBoundedString(rawBody, 'Sticky note body', 0, NOTE_BODY_MAX)
    noteRepo.saveStickyNoteBody(id, body, Date.now())
  })
  ipcMain.handle('sticky-note:reorder', (_, rawIds: unknown) => {
    const ids = validateStringArray(rawIds, 'Sticky note order').map((id, index) =>
      validateEntityId(id, `Sticky note order[${index}]`)
    )
    noteRepo.reorderStickyNotes(ids)
  })
  ipcMain.handle('sticky-note:delete', (_, rawId: unknown) =>
    noteRepo.deleteStickyNote(validateEntityId(rawId, 'Sticky note ID'))
  )
  ipcMain.handle(
    'thread:dismissSpecReview',
    async (_, projectId: unknown, threadId: unknown, specId: unknown, specVersion: unknown) => {
      const validProjectId = validateEntityId(projectId, 'Project ID')
      const validThreadId = validateEntityId(threadId, 'Thread ID')
      const validSpecId = validateEntityId(specId, 'Specification ID')
      const validSpecVersion = requireVersion(specVersion)
      const workflow = await specEngine.getWorkflowState(validProjectId, validThreadId)
      if (
        workflow?.activeSpecId !== validSpecId ||
        workflow.activeSpecVersion !== validSpecVersion
      ) {
        throw new Error('Only the active specification can be dismissed')
      }
      return threadManager.dismissSpecReview(
        validProjectId,
        validThreadId,
        validSpecId,
        validSpecVersion
      )
    }
  )
  ipcMain.handle('thread:setStatus', (_, projectId: unknown, threadId: unknown, status: unknown) =>
    threadManager.setStatus(
      validateEntityId(projectId, 'Project ID'),
      validateEntityId(threadId, 'Thread ID'),
      validateThreadStatus(status)
    )
  )
  ipcMain.handle('thread:setPinned', (_, projectId: unknown, threadId: unknown, pinned: unknown) =>
    threadManager.setPinned(
      validateEntityId(projectId, 'Project ID'),
      validateEntityId(threadId, 'Thread ID'),
      validateBoolean(pinned, 'Pinned')
    )
  )
  ipcMain.handle(
    'thread:setBookmarked',
    (_, projectId: unknown, threadId: unknown, bookmarked: unknown) =>
      threadManager.setBookmarked(
        validateEntityId(projectId, 'Project ID'),
        validateEntityId(threadId, 'Thread ID'),
        validateBoolean(bookmarked, 'Bookmarked')
      )
  )
  ipcMain.handle(
    'thread:setContextUsage',
    async (_, projectId: unknown, threadId: unknown, usage: unknown) => {
      const parsed = parseThreadContextUsage(usage)
      if (!parsed) throw new TypeError('Thread context usage is malformed')
      await threadManager.setContextUsage(
        validateEntityId(projectId, 'Project ID'),
        validateEntityId(threadId, 'Thread ID'),
        parsed
      )
    }
  )
  ipcMain.handle('thread:harnessUsage', async (_, projectId: unknown, threadId: unknown) => {
    const safeProjectId = validateEntityId(projectId, 'Project ID')
    const safeThreadId = validateEntityId(threadId, 'Thread ID')
    return threadManager.harnessUsageFor(safeProjectId, safeThreadId)
  })
  ipcMain.handle('thread:efficiencyKpis', async (_, projectId: unknown, threadId: unknown) => {
    const safeProjectId = validateEntityId(projectId, 'Project ID')
    const safeThreadId = validateEntityId(threadId, 'Thread ID')
    return threadManager.efficiencyKpisFor(safeProjectId, safeThreadId)
  })
  ipcMain.handle('thread:markRead', async (_, projectId: string, threadId: string) => {
    const safeThreadId = validateEntityId(threadId, 'Thread ID')
    return threadManager.markRead(projectId, safeThreadId)
  })
  ipcMain.handle('thread:markUnread', async (_, projectId: string, threadId: string) => {
    const safeThreadId = validateEntityId(threadId, 'Thread ID')
    return threadManager.markUnread(projectId, safeThreadId)
  })
  ipcMain.handle(
    'thread:setSettledOutcome',
    async (_, projectId: unknown, threadId: unknown, outcome: unknown) =>
      threadManager.setSettledOutcome(
        validateEntityId(projectId, 'Project ID'),
        validateEntityId(threadId, 'Thread ID'),
        validateThreadSettledOutcome(outcome)
      )
  )
  ipcMain.handle(
    'thread:draftActivity',
    (_, projectId: string, threadId: string, drafting: boolean) => {
      // Composer typing is the user working in the app, so it holds every
      // pending card's countdown just as answering a card does.
      validateEntityId(projectId, 'Project ID')
      validateEntityId(threadId, 'Thread ID')
      validateBoolean(drafting, 'Drafting')
      if (drafting) chatEngine?.noteUserActivity()
    }
  )
  ipcMain.handle(
    'thread:setDraftState',
    async (_, projectId: string, threadId: string, drafting: boolean, draftJson: string | null) => {
      const safeProjectId = validateEntityId(projectId, 'Project ID')
      const safeThreadId = validateEntityId(threadId, 'Thread ID')
      validateBoolean(drafting, 'Drafting')
      if (draftJson !== null) {
        if (typeof draftJson !== 'string') {
          throw new TypeError('Draft JSON must be a string or null')
        }
        if (draftJson.length > MAX_DRAFT_JSON_LENGTH) {
          throw new TypeError('Draft JSON exceeds the persistence limit')
        }
      }
      await threadManager.setDraftState(safeProjectId, safeThreadId, drafting, draftJson)
    }
  )
  ipcMain.handle('thread:listDrafting', async () => threadManager.listDraftingThreads())
  ipcMain.handle('thread:reorder', (_, projectId: unknown, orderedIds: unknown) =>
    threadManager.reorderThreads(
      validateEntityId(projectId, 'Project ID'),
      validateStringArray(orderedIds, 'Ordered IDs')
    )
  )
  ipcMain.handle(
    'thread:setSortOrder',
    (_, projectId: unknown, threadId: unknown, sortOrder: unknown) =>
      threadManager.setSortOrder(
        validateEntityId(projectId, 'Project ID'),
        validateEntityId(threadId, 'Thread ID'),
        validateSortOrder(sortOrder)
      )
  )
  ipcMain.handle('thread:reorderPinned', (_, projectId: unknown, orderedPinnedIds: unknown) =>
    threadManager.reorderPinnedThreads(
      validateEntityId(projectId, 'Project ID'),
      validateStringArray(orderedPinnedIds, 'Ordered pinned IDs')
    )
  )
  ipcMain.handle('thread:reorderPinnedGlobal', (_, orderedPinnedIds: unknown) =>
    threadManager.reorderPinnedThreadsGlobal(
      validateStringArray(orderedPinnedIds, 'Ordered pinned IDs')
    )
  )
  ipcMain.handle(
    'thread:reorderScope',
    (_, projectId: unknown, bucketId: unknown, slice: unknown, orderedIds: unknown) =>
      threadManager.reorderScopeThreads(
        validateEntityId(projectId, 'Project ID'),
        validateEntityId(bucketId, 'Scope bucket ID'),
        validateScopeSlice(slice),
        validateStringArray(orderedIds, 'Ordered scope thread IDs')
      )
  )
  ipcMain.handle(
    'thread:updateSettings',
    async (_, projectId: unknown, threadId: unknown, settings: unknown) => {
      const safeProjectId = validateEntityId(projectId, 'Project ID')
      const safeThreadId = validateEntityId(threadId, 'Thread ID')
      const safeSettings = validateThreadSettings(settings)
      await threadCreation.awaitReady(safeThreadId)
      const before = await threadManager.getThread(safeProjectId, safeThreadId)
      const updated = await threadManager.updateSettings(safeProjectId, safeThreadId, safeSettings)
      // Switching reporting back on for a worker that already finished while it
      // was off must settle its Assignment task as done. Otherwise the task
      // stays `running` forever, because the finished thread will never submit
      // the report the lifecycle is waiting for.
      const reportingTurnedOn =
        before?.settings?.reportToCoordinator === false &&
        safeSettings.reportToCoordinator !== false
      if (
        reportingTurnedOn &&
        updated.assignmentRole === 'worker' &&
        updated.assignmentId &&
        updated.coordinatorThreadId &&
        updated.status === 'completed'
      ) {
        const plan = await ctx.assignmentEngine.completeFinishedWorkerTask(
          updated.assignmentId,
          updated.id
        )
        const coordinator = plan.coordinatorThreadId
          ? await threadManager.getThread(safeProjectId, plan.coordinatorThreadId)
          : null
        if (coordinator) broadcastThreadUpdate(coordinator)
        broadcastThreadUpdate(updated)
      }
      return updated
    }
  )
  ipcMain.handle(
    'thread:setIndependentAudit',
    async (_, projectId: unknown, threadId: unknown, enabled: unknown) => {
      const safeProjectId = validateEntityId(projectId, 'Project ID')
      const safeThreadId = validateEntityId(threadId, 'Thread ID')
      if (typeof enabled !== 'boolean') {
        throw new Error('Independent audit toggle must be a boolean')
      }
      await threadCreation.awaitReady(safeThreadId)
      return threadManager.setIndependentAudit(safeProjectId, safeThreadId, enabled)
    }
  )
  /**
   * The thread a fork was copied from, for the composer that shows it.
   *
   * A fork writes its parent into its own branch metadata and nothing else reads
   * it, so this is the surface that turns that fact into a thread reference the
   * renderer can draw. A parent that has since been deleted resolves to null, and
   * the turn still tells the agent to work with the context it already has.
   */
  ipcMain.handle('thread:forkOrigin', async (_, projectId: unknown, threadId: unknown) => {
    const safeProjectId = validateEntityId(projectId, 'Project ID')
    const safeThreadId = validateEntityId(threadId, 'Thread ID')
    const origin = await readForkOrigin(safeProjectId, safeThreadId)
    if (!origin) return null
    const parent = await threadManager.getThreadById(origin.parentThreadId)
    if (!parent) return null
    return {
      parentProjectId: parent.projectId,
      parentThreadId: parent.id,
      parentTitle: parent.title
    }
  })
  ipcMain.handle(
    'thread:fork',
    async (
      _,
      projectId: unknown,
      threadId: unknown,
      title: unknown,
      checkpointId?: unknown,
      messageId?: unknown,
      targetProjectId?: unknown
    ) => {
      const safeProjectId = validateEntityId(projectId, 'Project ID')
      const safeThreadId = validateEntityId(threadId, 'Thread ID')
      const safeTitle = requireString(title, 'Fork title')
      const safeCheckpointId =
        checkpointId === undefined
          ? undefined
          : validateEntityId(checkpointId, 'Checkpoint ID', 256)
      const safeMessageId =
        messageId === undefined ? undefined : validateBoundedString(messageId, 'Message ID', 1, 256)
      const safeTargetProjectId =
        targetProjectId === undefined
          ? undefined
          : validateEntityId(targetProjectId, 'Target project ID')
      const forked = await threadManager.forkThread(
        safeProjectId,
        safeThreadId,
        safeTitle,
        safeCheckpointId,
        safeMessageId,
        safeTargetProjectId
      )
      if (forked.workingDirectory) {
        const branch = await repositoryService.getCurrentBranch(forked.workingDirectory)
        if (branch) {
          await threadManager.setBranch(forked.projectId, forked.id, branch)
          forked.branch = branch
        }
      }
      return forked
    }
  )
}
