import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createTestDb, destroyTestDb } from '../../main/database/test-helper'
import { ProjectRepo } from '../../../src/main/database/repositories/project-repo'
import { ThreadRepo } from '../../../src/main/database/repositories/thread-repo'
import type { Database } from '../../../src/main/database/database'
import type { AgentMessage, ThreadSettings, ScopeBucket } from '../../../src/lib/types'
import { AllThreadsProtectedError, ThreadManager } from '../../../src/lib/engines/thread-manager'
import { ensureFeatureSlug } from '../../../src/lib/project-artifacts'
import { AgentMessageRepo } from '../../../src/main/database/repositories/agent-message-repo'
import { ThreadCheckpointRepo } from '../../../src/main/database/repositories/thread-checkpoint-repo'
import { removeTempRoot } from '../../helpers/temp-root'

const temporaryDatabases: Database[] = []
const originalConfigRoot = process.env['CODEINOVEN_CONFIG_ROOT']
let temporaryConfigRoot = ''

beforeEach(() => {
  temporaryConfigRoot = mkdtempSync(join(tmpdir(), 'codeinoven-thread-manager-'))
  process.env['CODEINOVEN_CONFIG_ROOT'] = temporaryConfigRoot
})

async function createManager(threadLimit = 70): Promise<{
  manager: ThreadManager
  db: Database
}> {
  const db = await createTestDb()
  temporaryDatabases.push(db)
  new ProjectRepo(db).upsert({
    id: 'project1',
    name: 'Test project',
    path: '/tmp/project1',
    source: 'local',
    providerId: 'openai',
    workflowId: 'default',
    threadLimit,
    changeTrackingMode: 'manual',
    createdAt: Date.now(),
    updatedAt: Date.now()
  })
  return { manager: new ThreadManager(db), db }
}

async function createManagerWithRoots(
  roots: Map<string, string>,
  threadLimit = 70
): Promise<{ manager: ThreadManager; db: Database }> {
  const db = await createTestDb()
  temporaryDatabases.push(db)
  new ProjectRepo(db).upsert({
    id: 'project1',
    name: 'Test project',
    path: '/tmp/project1',
    source: 'local',
    providerId: 'openai',
    workflowId: 'default',
    threadLimit,
    changeTrackingMode: 'manual',
    createdAt: Date.now(),
    updatedAt: Date.now()
  })
  const manager = new ThreadManager(db, undefined, undefined, undefined, {
    async resolveCompatibilityRoot(projectId, scopeBucketId) {
      if (!scopeBucketId) return null
      const root = roots.get(`${projectId}:${scopeBucketId}`)
      if (!root) throw new Error(`Unhealthy scope: ${projectId}:${scopeBucketId}`)
      return root
    }
  })
  return { manager, db }
}

afterEach(async () => {
  vi.useRealTimers()
  temporaryDatabases.splice(0).forEach(destroyTestDb)
  await removeTempRoot(temporaryConfigRoot)
  temporaryConfigRoot = ''
  if (originalConfigRoot === undefined) delete process.env['CODEINOVEN_CONFIG_ROOT']
  else process.env['CODEINOVEN_CONFIG_ROOT'] = originalConfigRoot
})

describe('ThreadManager', () => {
  it('persists the complete thread lifecycle and messages across a manager restart', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-26T10:00:00.000Z'))
    const { manager, db } = await createManager()
    const initialSettings: ThreadSettings = {
      harnessId: 'opencode',
      providerId: 'anthropic',
      modelId: 'claude-sonnet',
      thinkingLevel: 'medium',
      permissionLevel: 'auto_review'
    }
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'anthropic',
      title: 'Initial title',
      workingDirectory: '/work/initial',
      settings: initialSettings
    })

    const persistedInitial = { ...thread, userInputLocked: false }
    expect(await manager.getThread('project1', thread.id)).toMatchObject(persistedInitial)
    expect(await manager.listThreads('project1')).toMatchObject([persistedInitial])

    vi.setSystemTime(new Date('2026-07-26T10:01:00.000Z'))
    const updated = await manager.updateThread('project1', thread.id, {
      title: 'Updated title',
      providerId: 'openai',
      workingDirectory: '/work/updated'
    })
    expect(updated).toMatchObject({
      title: 'Updated title',
      providerId: 'openai',
      workingDirectory: '/work/updated'
    })

    const updatedSettings: ThreadSettings = {
      harnessId: 'codex',
      providerId: 'openai',
      modelId: 'gpt-5',
      thinkingLevel: 'high',
      permissionLevel: 'auto_review'
    }
    await manager.updateSettings('project1', thread.id, updatedSettings)
    await manager.setSessionId('project1', thread.id, 'session-123')
    await manager.setStatus('project1', thread.id, 'interrupted')

    const messages: AgentMessage[] = [
      {
        id: 'message-1',
        role: 'user',
        origin: 'provider',
        parts: [
          {
            type: 'text',
            id: 'part-1',
            messageID: 'message-1',
            text: 'Continue the build'
          }
        ],
        createdAt: Date.now()
      },
      {
        id: 'message-2',
        role: 'assistant',
        origin: 'provider',
        parts: [
          {
            type: 'text',
            id: 'part-2',
            messageID: 'message-2',
            text: 'Checkpoint restored'
          }
        ],
        modelId: 'gpt-5',
        providerId: 'openai',
        createdAt: Date.now(),
        completedAt: Date.now()
      }
    ]
    await manager.saveMessages('project1', thread.id, messages)

    const restartedManager = new ThreadManager(db)
    const persisted = await restartedManager.getThread('project1', thread.id)

    expect(persisted).toMatchObject({
      id: thread.id,
      title: 'Updated title',
      providerId: 'openai',
      workingDirectory: '/work/updated',
      status: 'interrupted',
      settings: updatedSettings,
      sessionId: 'session-123'
    })
    expect(await restartedManager.listThreads('project1')).toEqual([persisted])
    expect(await restartedManager.loadMessages('project1', thread.id)).toEqual(messages)
  })

  it('lists attachment file parts across the whole thread, excluding raw text artifacts', async () => {
    const { manager } = await createManager()
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Attachment history'
    })
    const base = 1_700_000_000_000
    const messages: AgentMessage[] = [
      {
        id: 'u-1',
        role: 'user',
        parts: [
          {
            type: 'file',
            id: 'u-1-file',
            messageID: 'u-1',
            mime: 'image/png',
            filename: 'first.png',
            url: 'appfile://thread/project1/attachments/first.png'
          }
        ],
        createdAt: base
      },
      {
        id: 'cio-artifact-html',
        role: 'assistant',
        parts: [
          {
            type: 'text',
            id: 'artifact-text',
            messageID: 'cio-artifact-html',
            phase: 'final_answer',
            text: '```artifact-html\n<p>raw</p>\n```'
          }
        ],
        createdAt: base + 1
      },
      {
        id: 'cio-artifact-video',
        role: 'assistant',
        parts: [
          {
            type: 'file',
            id: 'artifact-video',
            messageID: 'cio-artifact-video',
            mime: 'video/mp4',
            filename: 'clip.mp4',
            url: 'appfile://thread/project1/attachments/clip.mp4'
          }
        ],
        createdAt: base + 2
      }
    ]
    await manager.saveMessages('project1', thread.id, messages)

    const attachments = await manager.listAttachments('project1', thread.id)
    expect(attachments).toEqual([
      {
        messageId: 'u-1',
        url: 'appfile://thread/project1/attachments/first.png',
        filename: 'first.png',
        mime: 'image/png',
        annotatable: false
      },
      {
        messageId: 'cio-artifact-video',
        url: 'appfile://thread/project1/attachments/clip.mp4',
        filename: 'clip.mp4',
        mime: 'video/mp4',
        annotatable: true
      }
    ])
  })

  it('permanently deletes the oldest unpinned thread at the limit while preserving pinned threads', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-26T11:00:00.000Z'))
    const { manager } = await createManager(2)
    const pinned = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Pinned'
    })
    await manager.setPinned('project1', pinned.id, true)

    vi.setSystemTime(new Date('2026-07-26T11:01:00.000Z'))
    const oldestUnpinned = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Oldest unpinned'
    })

    vi.setSystemTime(new Date('2026-07-26T11:02:00.000Z'))
    const newest = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Newest'
    })
    const listed = await manager.listThreads('project1')

    expect(await manager.getThread('project1', oldestUnpinned.id)).toBeNull()
    expect(await manager.getThread('project1', pinned.id)).not.toBeNull()
    expect(listed.map((thread) => thread.id)).toEqual([pinned.id, newest.id])
  })

  it('preserves spec threads during capacity cleanup and allows explicit deletion', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-26T11:30:00.000Z'))
    const { manager } = await createManager(2)
    const spec = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Long-lived spec'
    })
    await manager.setStatus('project1', spec.id, 'spec')

    vi.setSystemTime(new Date('2026-07-26T11:31:00.000Z'))
    const ordinary = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Evictable thread'
    })

    vi.setSystemTime(new Date('2026-07-26T11:32:00.000Z'))
    const newest = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Newest thread'
    })

    expect(await manager.getThread('project1', spec.id)).not.toBeNull()
    expect(await manager.getThread('project1', ordinary.id)).toBeNull()
    expect(await manager.getThread('project1', newest.id)).not.toBeNull()
    expect(await manager.getThreadCapacity('project1')).toMatchObject({
      activeCount: 2,
      pinnedCount: 0,
      protectedCount: 1,
      deletableCount: 1
    })

    await manager.deleteThread('project1', spec.id)
    expect(await manager.getThread('project1', spec.id)).toBeNull()
  })

  it('refuses to exceed the limit when every active thread is protected', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-26T12:00:00.000Z'))
    const { manager } = await createManager(2)
    const first = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'First'
    })
    const second = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Second'
    })
    await manager.setPinned('project1', first.id, true)
    await manager.setPinned('project1', second.id, true)

    await expect(
      manager.createThread({
        projectId: 'project1',
        providerId: 'openai',
        title: 'Cannot fit'
      })
    ).rejects.toThrow(AllThreadsProtectedError)

    const capacity = await manager.getThreadCapacity('project1')
    expect(capacity).toMatchObject({
      limit: 2,
      activeCount: 2,
      pinnedCount: 2,
      protectedCount: 2,
      deletableCount: 0
    })
  })

  it('never evicts a working thread, even when it is the oldest candidate', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-26T13:00:00.000Z'))
    const { manager } = await createManager(2)
    const working = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Running now'
    })
    await manager.setStatus('project1', working.id, 'executing')

    vi.setSystemTime(new Date('2026-07-26T13:01:00.000Z'))
    const idle = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Idle'
    })

    // The bucket is full and the running thread is the oldest row, so eviction
    // must skip it and take the idle thread instead of killing live work.
    vi.setSystemTime(new Date('2026-07-26T13:02:00.000Z'))
    const created = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Created'
    })
    expect(await manager.getThread('project1', working.id)).not.toBeNull()
    expect(await manager.getThread('project1', idle.id)).toBeNull()
    expect(await manager.getThread('project1', created.id)).not.toBeNull()
  })

  it('finalizes a deferred create before capacity eviction finishes', async () => {
    const { manager } = await createManager(1)
    const first = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'First'
    })
    const { thread, finalize } = manager.prepareCreateThread(
      {
        projectId: 'project1',
        providerId: 'openai',
        title: 'Second'
      },
      { deferEviction: true }
    )
    await finalize()
    // The new thread is ready before the old one's teardown completes.
    expect(await manager.getThread('project1', thread.id)).not.toBeNull()
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if ((await manager.getThread('project1', first.id)) === null) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(await manager.getThread('project1', first.id)).toBeNull()
  })

  it('never evicts a thread parked on the user for an answer', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-26T13:30:00.000Z'))
    const { manager } = await createManager(2)
    const parked = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Waiting on a permission card'
    })
    await manager.setStatus('project1', parked.id, 'awaiting_approval')

    vi.setSystemTime(new Date('2026-07-26T13:31:00.000Z'))
    const idle = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Idle'
    })

    vi.setSystemTime(new Date('2026-07-26T13:32:00.000Z'))
    await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Created'
    })
    expect(await manager.getThread('project1', parked.id)).not.toBeNull()
    expect(await manager.getThread('project1', idle.id)).toBeNull()
  })

  it('never evicts an unread thread', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-26T14:00:00.000Z'))
    const { manager } = await createManager(2)
    const finished = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Finished, never opened'
    })
    await manager.setStatus('project1', finished.id, 'completed')
    await manager.markUnread('project1', finished.id)

    vi.setSystemTime(new Date('2026-07-26T14:01:00.000Z'))
    const idle = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Idle'
    })

    // The unread result is the oldest candidate and still survives: the dot the
    // user was promised must not disappear before they opened the thread.
    vi.setSystemTime(new Date('2026-07-26T14:02:00.000Z'))
    await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Created'
    })
    expect(await manager.getThread('project1', finished.id)).not.toBeNull()
    expect(await manager.getThread('project1', idle.id)).toBeNull()
  })

  it('refuses to exceed the limit when every thread is unread or working', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-26T14:30:00.000Z'))
    const { manager } = await createManager(2)
    const running = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Running'
    })
    await manager.setStatus('project1', running.id, 'planning')
    const unread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Unread'
    })
    await manager.setStatus('project1', unread.id, 'completed')
    await manager.markUnread('project1', unread.id)

    await expect(
      manager.createThread({
        projectId: 'project1',
        providerId: 'openai',
        title: 'Cannot fit'
      })
    ).rejects.toThrow(AllThreadsProtectedError)

    expect(await manager.getThread('project1', running.id)).not.toBeNull()
    expect(await manager.getThread('project1', unread.id)).not.toBeNull()
  })

  it('keeps a stable feature slug across renames and forks', async () => {
    const { manager, db } = await createManager()
    const parent = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Markdown Rendering'
    })
    const featureSlug = await ensureFeatureSlug(db, 'project1', parent.id)
    await manager.updateThread('project1', parent.id, { title: 'Renamed conversation' })

    const fork = await manager.forkThread('project1', parent.id, 'Renamed conversation (fork)')

    expect(featureSlug).toBe('markdown-rendering')
    expect(fork.featureSlug).toBe(featureSlug)
    expect((await manager.getThread('project1', parent.id))?.featureSlug).toBe(featureSlug)
  })

  it("records a fork's lineage instead of copying the parent transcript", async () => {
    const { manager, db } = await createManager()
    const settings: ThreadSettings = {
      harnessId: 'opencode',
      providerId: 'openai',
      modelId: 'gpt-5',
      thinkingLevel: 'medium',
      permissionLevel: 'auto_review'
    }
    const parent = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Parent history',
      settings
    })
    await manager.setSessionId('project1', parent.id, 'session-parent', 'opencode')
    const boundaryAt = 1_700_000_000_000
    const history: AgentMessage[] = [
      {
        id: 'history-1',
        role: 'user',
        parts: [{ type: 'text', text: 'before the fork' }],
        createdAt: boundaryAt
      } as AgentMessage,
      {
        id: 'history-2',
        role: 'assistant',
        parts: [{ type: 'text', text: 'the answer before the fork' }],
        createdAt: boundaryAt + 1
      } as AgentMessage
    ]
    await manager.saveMessages('project1', parent.id, history)

    const fork = await manager.forkThread(
      'project1',
      parent.id,
      'Parent history (fork)',
      undefined,
      'history-1'
    )

    // The parent keeps its transcript and the fork holds none of it: the history
    // lives in one place, and the fork points at it.
    const messages = new AgentMessageRepo(db)
    expect(await messages.countConversationByThread(parent.id)).toBe(2)
    expect(await messages.countByThread(fork.id)).toBe(0)
    expect(await messages.countConversationByThread(fork.id)).toBe(0)

    const checkpoints = await new ThreadCheckpointRepo(db).listViaWorker(fork.id)
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0]).toMatchObject({
      threadId: fork.id,
      kind: 'fork',
      parentThreadId: parent.id,
      sessionId: 'session-parent',
      harnessId: 'opencode',
      projectPath: '/tmp/project1',
      boundaryMessageId: 'history-1',
      boundaryCreatedAt: boundaryAt
    })
  })

  it("shows a fork's inherited transcript, and a fork of a fork reaches the grandparent", async () => {
    const { manager, db } = await createManager()
    const parent = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Grandparent history'
    })
    const base = 1_700_000_000_000
    await manager.saveMessages('project1', parent.id, [
      {
        id: 'history-1',
        role: 'user',
        parts: [{ type: 'text', text: 'the first request' }],
        createdAt: base
      } as AgentMessage,
      {
        id: 'history-2',
        role: 'assistant',
        parts: [{ type: 'text', text: 'the first answer' }],
        createdAt: base + 1
      } as AgentMessage,
      {
        id: 'history-3',
        role: 'user',
        parts: [{ type: 'text', text: 'a later request after the fork point' }],
        createdAt: base + 2
      } as AgentMessage
    ])

    // Fork cut at the second message: the conversation screen must open on the
    // parent's history up to that point, not on a blank thread.
    const fork = await manager.forkThread(
      'project1',
      parent.id,
      'First fork',
      undefined,
      'history-2'
    )
    const firstPage = await manager.loadMessagePage('project1', fork.id, undefined, 50)
    expect(firstPage.messages.map((message) => message.id)).toEqual(['history-1', 'history-2'])

    // The fork's own turn reads on after the inherited history.
    await manager.saveMessages('project1', fork.id, [
      {
        id: 'fork-1',
        role: 'user',
        parts: [{ type: 'text', text: 'continue from here' }],
        createdAt: base + 10
      } as AgentMessage
    ])
    const withOwn = await manager.loadMessagePage('project1', fork.id, undefined, 50)
    expect(withOwn.messages.map((message) => message.id)).toEqual([
      'history-1',
      'history-2',
      'fork-1'
    ])

    // A fork of the fork can be cut at an inherited message (the grandparent's),
    // and shows exactly what that point covered.
    const grandchild = await manager.forkThread(
      'project1',
      fork.id,
      'Second fork',
      undefined,
      'history-1'
    )
    const grandchildPage = await manager.loadMessagePage('project1', grandchild.id, undefined, 50)
    expect(grandchildPage.messages.map((message) => message.id)).toEqual(['history-1'])

    // Cut at the fork's own message: inherited history plus that turn.
    const sibling = await manager.forkThread('project1', fork.id, 'Third fork', undefined, 'fork-1')
    const siblingPage = await manager.loadMessagePage('project1', sibling.id, undefined, 50)
    expect(siblingPage.messages.map((message) => message.id)).toEqual([
      'history-1',
      'history-2',
      'fork-1'
    ])

    // Still no copies: every row lives in the thread that wrote it.
    const messages = new AgentMessageRepo(db)
    expect(await messages.countConversationByThread(fork.id)).toBe(1)
    expect(await messages.countConversationByThread(grandchild.id)).toBe(0)
    expect(await messages.countConversationByThread(sibling.id)).toBe(0)
  })

  it('uses readable suffixes when unrelated features have the same title', async () => {
    const { manager, db } = await createManager()
    const first = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Shared title'
    })
    const second = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Shared title'
    })

    expect(await ensureFeatureSlug(db, 'project1', first.id)).toBe('shared-title')
    expect(await ensureFeatureSlug(db, 'project1', second.id)).toBe('shared-title-2')
  })

  it('detects same-count/same-final-id transcript edits and appends only deltas', async () => {
    const { manager, db } = await createManager()
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Delta'
    })
    const repo = new AgentMessageRepo(db)

    const a1: AgentMessage = {
      id: 'delta-1',
      role: 'assistant',
      parts: [{ type: 'text', id: 'p1', messageID: 'delta-1', text: 'original' }],
      createdAt: 100
    }
    const b: AgentMessage = {
      id: 'delta-2',
      role: 'assistant',
      parts: [{ type: 'text', id: 'p2', messageID: 'delta-2', text: 'final' }],
      createdAt: 200
    }
    const first = await manager.upsertMessages('project1', thread.id, [a1, b], 'sess')
    expect(first.applied).toBe(2)
    expect(first.noop).toBe(false)
    const cursorAfterFirst = await repo.getProviderCursor(thread.id, 'sess')
    expect(cursorAfterFirst?.lastMessageId).toBe('delta-2')

    // True noop: identical transcript → zero writes (cursor row untouched).
    const beforeNoop = await repo.getProviderCursor(thread.id, 'sess')
    const noop = await manager.upsertMessages('project1', thread.id, [a1, b], 'sess')
    expect(noop.applied).toBe(0)
    expect(noop.skipped).toBe(2)
    expect(noop.noop).toBe(true)
    expect(noop.cursor).toBeNull()
    expect((await repo.getProviderCursor(thread.id, 'sess'))?.syncedAt).toBe(beforeNoop?.syncedAt)

    // Same count and same final id, but the first message was edited in place.
    const a1Edited: AgentMessage = {
      ...a1,
      parts: [{ type: 'text', id: 'p1', messageID: 'delta-1', text: 'edited' }]
    }
    const edited = await manager.upsertMessages('project1', thread.id, [a1Edited, b], 'sess')
    expect(edited.applied).toBe(1)
    expect(edited.skipped).toBe(1)
    expect(edited.noop).toBe(false)

    const persisted = await manager.loadMessages('project1', thread.id)
    expect(persisted.find((m) => m.id === 'delta-1')?.parts).toEqual([
      { type: 'text', id: 'p1', messageID: 'delta-1', text: 'edited' }
    ])
    expect(persisted.find((m) => m.id === 'delta-2')?.parts).toEqual(b.parts)
  })

  it('treats deleting a thread that is already gone as a finished deletion', async () => {
    const { manager } = await createManager()
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Deleted twice'
    })

    await manager.deleteThread('project1', thread.id)
    // A second delete (a retry, a cascade that already swept this thread, or two
    // windows acting on the same row) must not report the deletion as a failed
    // cleanup: the row it was asked to remove is gone.
    await expect(manager.deleteThread('project1', thread.id)).resolves.toBeUndefined()
    // Ownership is still enforced: an existing thread of another project can
    // never be deleted through this project's id.
    await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Owned elsewhere'
    })
    const other = await manager.listThreads('project1')
    await expect(manager.deleteThread('missing-project', other[0].id)).rejects.toThrow(
      'Thread not found in project missing-project'
    )
  })

  it('keeps the last settings update when two model changes race', async () => {
    const { manager } = await createManager()
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Model race'
    })
    const older: ThreadSettings = {
      harnessId: 'pi',
      providerId: 'anthropic',
      modelId: 'older-model',
      thinkingLevel: 'medium',
      permissionLevel: 'auto_review'
    }
    const newer: ThreadSettings = { ...older, modelId: 'newer-model' }
    const first = manager.updateSettings('project1', thread.id, older)
    const second = manager.updateSettings('project1', thread.id, newer)
    await Promise.all([first, second])
    expect((await manager.getThread('project1', thread.id))?.settings?.modelId).toBe('newer-model')
  })

  it('rejects mutations while a deletion is in flight instead of resurrecting the thread', async () => {
    const db = await createTestDb()
    temporaryDatabases.push(db)
    new ProjectRepo(db).upsert({
      id: 'project1',
      name: 'Test project',
      path: '/tmp/project1',
      source: 'local',
      providerId: 'openai',
      workflowId: 'default',
      threadLimit: 70,
      changeTrackingMode: 'manual',
      createdAt: Date.now(),
      updatedAt: Date.now()
    })
    let releaseDelete!: () => void
    const deleteHold = new Promise<void>((resolve) => {
      releaseDelete = resolve
    })
    const manager = new ThreadManager(db, undefined, () => deleteHold)
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Being deleted'
    })
    const deleting = manager.deleteThread('project1', thread.id)
    await expect(
      manager.updateSettings('project1', thread.id, {
        harnessId: 'pi',
        providerId: 'anthropic',
        modelId: 'late-model',
        thinkingLevel: 'medium',
        permissionLevel: 'auto_review'
      })
    ).rejects.toThrow('Thread is being deleted')
    releaseDelete()
    await deleting
    expect(await manager.getThread('project1', thread.id)).toBeNull()
  })
})

describe('ThreadManager oven settings guard', () => {
  const ovenSettings = (ovenId: string, ovenPath?: string): ThreadSettings => ({
    harnessId: 'opencode',
    providerId: 'anthropic',
    modelId: 'claude-sonnet',
    thinkingLevel: 'medium',
    permissionLevel: 'auto_review',
    ovenId,
    ...(ovenPath ? { ovenPath } : {})
  })

  it('refuses a checkout change from the settings API while the thread is executing', async () => {
    const { manager } = await createManager()
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'anthropic',
      title: 'Oven turn',
      settings: ovenSettings('oven-remote', 'C:\\work\\old')
    })
    await manager.setStatus('project1', thread.id, 'executing')

    await expect(
      manager.updateSettings('project1', thread.id, ovenSettings('oven-remote', 'C:\\work\\new'))
    ).rejects.toThrow('Stop or finish the active turn before changing Ovens.')
  })

  it('records the checkout a running turn resolved for its own thread', async () => {
    const { manager } = await createManager()
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'anthropic',
      title: 'Oven turn',
      settings: ovenSettings('oven-remote')
    })
    await manager.setStatus('project1', thread.id, 'executing')

    const updated = await manager.bindOvenCheckout(
      'project1',
      thread.id,
      ovenSettings('oven-remote', 'C:\\Users\\dev\\.cio\\work\\repo')
    )

    expect(updated.status).toBe('executing')
    expect(updated.settings?.ovenPath).toBe('C:\\Users\\dev\\.cio\\work\\repo')
    expect((await manager.getThread('project1', thread.id))?.settings?.ovenPath).toBe(
      'C:\\Users\\dev\\.cio\\work\\repo'
    )
  })

  it('still refuses a different Oven on a running turn even for a checkout bind', async () => {
    const { manager } = await createManager()
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'anthropic',
      title: 'Oven turn',
      settings: ovenSettings('oven-remote')
    })
    await manager.setStatus('project1', thread.id, 'executing')

    await expect(
      manager.bindOvenCheckout('project1', thread.id, ovenSettings('oven-other', 'C:\\work'))
    ).rejects.toThrow('Stop or finish the active turn before changing Ovens.')
  })
})

describe('ThreadManager scope-root propagation', () => {
  it('derives the compatibility working directory from the destination scope on create', async () => {
    const roots = new Map([['project1:scope-a', '/worktrees/feature-a']])
    const { manager } = await createManagerWithRoots(roots)
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Scoped thread',
      scopeBucketId: 'scope-a',
      // A renderer-supplied directory must never override the resolved root.
      workingDirectory: '/renderer/chose/this'
    })
    expect(thread.scopeBucketId).toBe('scope-a')
    expect(thread.workingDirectory).toBe('/worktrees/feature-a')
  })

  it('re-derives the working directory when a thread moves between scopes', async () => {
    const roots = new Map([
      ['project1:scope-a', '/worktrees/feature-a'],
      ['project1:default', '/tmp/project1']
    ])
    const { manager } = await createManagerWithRoots(roots)
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Mover',
      scopeBucketId: 'scope-a'
    })
    expect(thread.workingDirectory).toBe('/worktrees/feature-a')

    const moved = await manager.updateThread('project1', thread.id, {
      scopeBucketId: 'default'
    })
    expect(moved.scopeBucketId).toBe('default')
    expect(moved.workingDirectory).toBe('/tmp/project1')

    const back = await manager.updateThread('project1', thread.id, {
      scopeBucketId: 'scope-a'
    })
    expect(back.workingDirectory).toBe('/worktrees/feature-a')
  })

  it('fails closed when a moved-to managed scope is unhealthy', async () => {
    const roots = new Map([['project1:scope-a', '/worktrees/feature-a']])
    const { manager } = await createManagerWithRoots(roots)
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Stuck',
      scopeBucketId: 'scope-a'
    })
    await expect(
      manager.updateThread('project1', thread.id, { scopeBucketId: 'broken-scope' })
    ).rejects.toThrow(/Unhealthy scope/)
  })

  it('gives same-scope forks the resolved root and cross-project forks the destination default', async () => {
    const roots = new Map([['project1:scope-a', '/worktrees/feature-a']])
    const { manager } = await createManagerWithRoots(roots)
    const parent = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Parent',
      scopeBucketId: 'scope-a'
    })
    await manager.saveMessages('project1', parent.id, [
      {
        id: 'm1',
        role: 'user',
        parts: [{ type: 'text', text: 'hello' }],
        createdAt: Date.now()
      } as AgentMessage
    ])
    const fork = await manager.forkThread('project1', parent.id, 'Fork')
    expect(fork.scopeBucketId).toBe('scope-a')
    expect(fork.workingDirectory).toBe('/worktrees/feature-a')
  })
})

describe('ThreadManager per-scope thread buckets', () => {
  /** Persist a board with a pinned bucket and a worktree bucket alongside the default. */
  async function persistBucketedBoard(
    db: Database,
    scopes: { id: string; pinned?: boolean; worktree?: boolean }[]
  ) {
    const buckets: ScopeBucket[] = scopes.map((s) => ({
      id: s.id,
      name: s.id,
      sortOrder: 0,
      collapsed: false,
      collapsedSlices: [],
      pinned: s.pinned === true ? true : undefined,
      root:
        s.worktree === true
          ? {
              kind: 'worktree',
              directoryName: s.id,
              branch: 'feature-' + s.id,
              baseBranch: 'main',
              baseCommit: 'abc123',
              createdAt: Date.now(),
              environmentMode: 'copy',
              setup: { state: 'not_run', commands: [] }
            }
          : { kind: 'project' }
    }))
    // Ensure the Default scope is present and project-rooted.
    if (!buckets.some((b) => b.id === 'default')) {
      buckets.unshift({
        id: 'default',
        name: 'Default',
        sortOrder: 0,
        collapsed: false,
        collapsedSlices: [],
        root: { kind: 'project' }
      })
    }
    db.run(
      'INSERT OR REPLACE INTO scope_boards(project_id, data, updated_at) VALUES(?,?,?)',
      'project1',
      JSON.stringify({
        version: 2,
        buckets: buckets.map((b, i) => ({ ...b, sortOrder: i })),
        worktreeDefaults: { setupCommands: [], runSetupByDefault: true, environmentMode: 'copy' }
      }),
      Date.now()
    )
  }

  it('isolates eviction to the same scope bucket (worktree scope does not evict the regular bucket)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-01T10:00:00.000Z'))
    const { manager, db } = await createManager(2)
    await persistBucketedBoard(db, [{ id: 'scratch', worktree: true }])

    vi.setSystemTime(new Date('2026-08-01T10:01:00.000Z'))
    const regular = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Regular one',
      scopeBucketId: 'default'
    })
    vi.setSystemTime(new Date('2026-08-01T10:02:00.000Z'))
    const wtA = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Worktree A',
      scopeBucketId: 'scratch'
    })
    vi.setSystemTime(new Date('2026-08-01T10:03:00.000Z'))
    const wtB = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Worktree B',
      scopeBucketId: 'scratch'
    })
    // Worktree bucket is full (2). Adding a third evicts the oldest worktree thread...
    vi.setSystemTime(new Date('2026-08-01T10:04:00.000Z'))
    const wtC = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Worktree C',
      scopeBucketId: 'scratch'
    })
    expect(await manager.getThread('project1', wtA.id)).toBeNull()
    expect(await manager.getThread('project1', wtB.id)).not.toBeNull()
    expect(await manager.getThread('project1', wtC.id)).not.toBeNull()
    // ...but never touches the regular bucket.
    expect(await manager.getThread('project1', regular.id)).not.toBeNull()

    expect(await manager.getThreadCapacity('project1')).toMatchObject({
      limit: 2,
      activeCount: 1,
      pinnedScopeCount: 2
    })
  })

  it('pinned and worktree scopes each keep independent buckets', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-02T10:00:00.000Z'))
    const { manager, db } = await createManager(2)
    await persistBucketedBoard(db, [
      { id: 'pinned-a', pinned: true },
      { id: 'scratch', worktree: true }
    ])

    const step = vi.setSystemTime
    const pa = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'PA',
      scopeBucketId: 'pinned-a'
    })
    step(new Date('2026-08-02T10:00:01.000Z'))
    const pb = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'PB',
      scopeBucketId: 'pinned-a'
    })
    step(new Date('2026-08-02T10:00:02.000Z'))
    const sa = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'SA',
      scopeBucketId: 'scratch'
    })
    step(new Date('2026-08-02T10:00:03.000Z'))
    const sb = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'SB',
      scopeBucketId: 'scratch'
    })
    expect(await manager.getThread('project1', pa.id)).not.toBeNull()
    expect(await manager.getThread('project1', sa.id)).not.toBeNull()

    // Each bucket is full at 2; the next create only ever evicts its own bucket's thread.
    step(new Date('2026-08-02T10:00:04.000Z'))
    const pc = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'PC',
      scopeBucketId: 'pinned-a'
    })
    // The worktree bucket is untouched: still both of its threads.
    expect(await manager.getThread('project1', sa.id)).not.toBeNull()
    expect(await manager.getThread('project1', sb.id)).not.toBeNull()
    expect(await manager.getThread('project1', pa.id)).toBeNull()
    expect(await manager.getThread('project1', pb.id)).not.toBeNull()
    expect(await manager.getThread('project1', pc.id)).not.toBeNull()

    step(new Date('2026-08-02T10:00:05.000Z'))
    const sc = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'SC',
      scopeBucketId: 'scratch'
    })
    // The pinned bucket is untouched by the worktree bucket's own eviction.
    expect(await manager.getThread('project1', pb.id)).not.toBeNull()
    expect(await manager.getThread('project1', pc.id)).not.toBeNull()
    expect(await manager.getThread('project1', sa.id)).toBeNull()
    expect(await manager.getThread('project1', sb.id)).not.toBeNull()
    expect(await manager.getThread('project1', sc.id)).not.toBeNull()
  })
})

/** Write an archive the way `archive:set` does: through the database worker. */
async function archiveThroughWorker(
  db: Database,
  kind: 'thread' | 'project' | 'assistant',
  id: string
): Promise<void> {
  const statements = [
    {
      sql: 'INSERT INTO archives(kind, entity_id, archived_at) VALUES(?,?,?)',
      params: [kind, id, Date.now()]
    }
  ]
  if (kind === 'thread') {
    statements.push({ sql: 'UPDATE threads SET archived = 1 WHERE id = ?', params: [id] })
  }
  const result = await db.transactionViaWorker(statements)
  if (!result.ok) throw new Error('archive write failed')
}

describe('archived threads are invincible', () => {
  it('never evicts an archived thread and frees its capacity slot', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-01T10:00:00.000Z'))
    const { manager, db } = await createManager(2)
    const archived = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Keep this'
    })
    vi.setSystemTime(new Date('2026-09-01T10:01:00.000Z'))
    const live = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Live'
    })
    await archiveThroughWorker(db, 'thread', archived.id)

    // The archived thread no longer occupies a slot, so this create frees nothing.
    vi.setSystemTime(new Date('2026-09-01T10:02:00.000Z'))
    const first = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'First live create'
    })
    expect(await manager.getThread('project1', archived.id)).not.toBeNull()
    expect(await manager.getThread('project1', live.id)).not.toBeNull()
    expect(await manager.getThread('project1', first.id)).not.toBeNull()

    // The bucket is full with live threads now: the oldest live one makes room,
    // and the archived thread is still never the one that goes.
    vi.setSystemTime(new Date('2026-09-01T10:03:00.000Z'))
    const second = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Second live create'
    })
    expect(await manager.getThread('project1', archived.id)).not.toBeNull()
    expect(await manager.getThread('project1', live.id)).toBeNull()
    expect(await manager.getThread('project1', first.id)).not.toBeNull()
    expect(await manager.getThread('project1', second.id)).not.toBeNull()
  })

  it('keeps the threads of an archived project out of the capacity candidates', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-02T10:00:00.000Z'))
    const { manager, db } = await createManager(2)
    await manager.createThread({ projectId: 'project1', providerId: 'openai', title: 'One' })
    await manager.createThread({ projectId: 'project1', providerId: 'openai', title: 'Two' })
    await archiveThroughWorker(db, 'project', 'project1')

    // An archived project holds no candidates at all, so nothing in it is
    // evictable and its threads keep their conversations.
    const candidates = await new ThreadRepo(db).listCapacityCandidatesViaWorker('project1')
    expect(candidates).toHaveLength(0)
  })

  it('never sweeps an archived run with the task that owns it', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-03T10:00:00.000Z'))
    const { manager, db } = await createManager(2)
    const task = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Task',
      assistantId: 'assistant-1'
    })
    const run = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Run',
      assistantId: 'assistant-1',
      assistantTaskId: task.id
    })
    await archiveThroughWorker(db, 'thread', run.id)

    vi.setSystemTime(new Date('2026-09-03T10:01:00.000Z'))
    const otherA = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Other A'
    })
    vi.setSystemTime(new Date('2026-09-03T10:02:00.000Z'))
    const otherB = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Other B'
    })
    // The bucket is full and the task is the oldest candidate, but evicting it
    // would take the archived run down with it, so a live thread makes room.
    vi.setSystemTime(new Date('2026-09-03T10:03:00.000Z'))
    const created = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Created'
    })
    expect(await manager.getThread('project1', run.id)).not.toBeNull()
    expect(await manager.getThread('project1', task.id)).not.toBeNull()
    expect(await manager.getThread('project1', otherA.id)).toBeNull()
    expect(await manager.getThread('project1', otherB.id)).not.toBeNull()
    expect(await manager.getThread('project1', created.id)).not.toBeNull()
  })
})

describe('ThreadManager settled outcome rewrite', () => {
  async function settledThread(
    manager: ThreadManager,
    status: 'completed' | 'failed' | 'interrupted'
  ) {
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: `Settled ${status}`
    })
    return manager.setStatus('project1', thread.id, status)
  }

  it('pushes a read, done thread back to unread', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-10T10:00:00.000Z'))
    const { manager } = await createManager()
    const done = await settledThread(manager, 'completed')
    await manager.setStatus('project1', done.id, 'completed', { read: true })

    vi.setSystemTime(new Date('2026-09-10T10:05:00.000Z'))
    const unread = await manager.setSettledOutcome('project1', done.id, 'unread')

    expect(unread.status).toBe('completed')
    expect(unread.read).toBe(false)
    expect(unread.lastActivity).toBe(new Date('2026-09-10T10:05:00.000Z').getTime())
    expect(await manager.getThread('project1', done.id)).toMatchObject({
      status: 'completed',
      read: false
    })
  })

  it('turns an errored thread into a read, done one and clears its failure', async () => {
    const { manager } = await createManager()
    const failed = await settledThread(manager, 'failed')

    const done = await manager.setSettledOutcome('project1', failed.id, 'done')

    expect(done.status).toBe('completed')
    expect(done.read).toBe(true)
    expect(done.lastError).toBeUndefined()
    expect(done.lastOutcome).toBe('completed')
  })

  it('can settle an errored thread as unread', async () => {
    const { manager } = await createManager()
    const failed = await settledThread(manager, 'failed')

    const unread = await manager.setSettledOutcome('project1', failed.id, 'unread')

    expect(unread.status).toBe('completed')
    expect(unread.read).toBe(false)
  })

  it('marks a done thread as errored', async () => {
    const { manager } = await createManager()
    const done = await settledThread(manager, 'completed')
    await manager.setStatus('project1', done.id, 'completed', { read: true })

    const failed = await manager.setSettledOutcome('project1', done.id, 'error')

    expect(failed.status).toBe('failed')
    expect(failed.read).toBe(true)
    expect(failed.lastOutcome).toBe('failed')
  })

  it('treats a stopped run as done, so Done is a no-op and Unread still applies', async () => {
    const { manager } = await createManager()
    const stopped = await settledThread(manager, 'interrupted')

    expect((await manager.setSettledOutcome('project1', stopped.id, 'done')).status).toBe(
      'interrupted'
    )
    const unread = await manager.setSettledOutcome('project1', stopped.id, 'unread')
    expect(unread.status).toBe('completed')
    expect(unread.read).toBe(false)
  })

  it('refuses to rewrite a thread the app is still driving', async () => {
    const { manager } = await createManager()
    const thread = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Executing'
    })
    await manager.setStatus('project1', thread.id, 'executing')

    await expect(manager.setSettledOutcome('project1', thread.id, 'error')).rejects.toThrow(
      /cannot be marked error/
    )
    expect(await manager.getThread('project1', thread.id)).toMatchObject({ status: 'executing' })
  })

  it('leaves a thread that already reads as the requested outcome untouched', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-10T12:00:00.000Z'))
    const { manager } = await createManager()
    const done = await settledThread(manager, 'completed')

    vi.setSystemTime(new Date('2026-09-10T12:30:00.000Z'))
    const same = await manager.setSettledOutcome('project1', done.id, 'done')

    expect(same.lastActivity).toBe(done.lastActivity)
  })

  it('settles a pawn row, and refuses to promise it an unread state it never shows', async () => {
    const { manager } = await createManager()
    const spawner = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Spawner'
    })
    const pawn = await manager.createThread({
      projectId: 'project1',
      providerId: 'openai',
      title: 'Pawn',
      coordinatorThreadId: spawner.id,
      userInputLocked: true
    })
    await manager.setStatus('project1', pawn.id, 'failed')

    const done = await manager.setSettledOutcome('project1', pawn.id, 'done')
    expect(done.status).toBe('completed')

    await expect(manager.setSettledOutcome('project1', pawn.id, 'unread')).rejects.toThrow(
      /never presents an unread state/
    )
    expect(await manager.getThread('project1', pawn.id)).toMatchObject({
      status: 'completed',
      read: true
    })
  })
})
