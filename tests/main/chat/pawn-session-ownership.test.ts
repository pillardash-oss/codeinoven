import { describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: vi.fn((): unknown[] => []) },
  app: { isPackaged: false, getPath: () => tmpdir() },
  ipcMain: { handle: () => undefined }
}))

import { ChatEngineAssignmentWorkers } from '../../../src/main/chat/chat-engine/chat-engine-assignment-workers'
import type { ChatEngine } from '../../../src/main/chat/chat-engine'
import type { Thread, ThreadSettings } from '../../../src/lib/types'

/**
 * A pawn's session is opened from two places: the card in the conversation
 * that spawned it, and the pawn's own thread. Once either resolves the owner,
 * the other must still be allowed in instead of being refused as a stranger.
 */

const PROJECT_ID = 'project-1'
const SPAWNER_THREAD_ID = 'spawner-thread-1'
const OTHER_THREAD_ID = 'other-thread-1'
const PAWN_THREAD_ID = 'pawn-thread-1'
const SESSION_ID = 'session-1'

const settings: ThreadSettings = {
  harnessId: 'antigravity',
  providerId: 'google',
  modelId: 'gemini-helium',
  thinkingLevel: 'low',
  permissionLevel: 'auto_review',
  assignmentMode: false,
  loopMode: false
}

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: PROJECT_ID,
    providerId: 'google',
    title: id,
    titleSource: 'default',
    status: 'completed',
    pinned: false,
    archived: false,
    read: true,
    settings,
    createdAt: 1,
    updatedAt: 2,
    lastActivity: 2,
    workingDirectory: '/w/project-1',
    ...patch
  }
}

function workers(threads: Thread[], tracked: Map<string, unknown> = new Map()) {
  const host = {
    threadManager: {
      getThread: vi.fn(async (_projectId: string, threadId: string) => {
        return threads.find((candidate) => candidate.id === threadId) ?? null
      }),
      listThreads: vi.fn(async () => threads),
      loadMessageRecords: vi.fn(async () => [])
    },
    resolve: vi.fn(async () => ({
      projectPath: '/w/project-1',
      driverId: 'antigravity'
    })),
    state: { childSessionOwners: tracked }
  }
  return { host: host as unknown as ChatEngine, tracked }
}

describe('a pawn session is reachable from both threads that own it', () => {
  const spawner = thread(SPAWNER_THREAD_ID)
  const pawn = thread(PAWN_THREAD_ID, {
    sessionId: SESSION_ID,
    coordinatorThreadId: SPAWNER_THREAD_ID
  })
  const other = thread(OTHER_THREAD_ID)

  it('accepts the spawning thread once the pawn thread resolved the owner', async () => {
    const tracked = new Map<string, unknown>([
      [
        SESSION_ID,
        {
          projectId: PROJECT_ID,
          threadId: PAWN_THREAD_ID,
          projectPath: '/w/project-1',
          driverId: 'antigravity'
        }
      ]
    ])
    const { host } = workers([spawner, pawn, other], tracked)
    const unit = new ChatEngineAssignmentWorkers(host)

    const owner = await unit.resolveChildSessionOwner(PROJECT_ID, SPAWNER_THREAD_ID, SESSION_ID)

    expect(owner.threadId).toBe(PAWN_THREAD_ID)
  })

  it('accepts the spawning thread on a reopen with nothing tracked in memory', async () => {
    const { host, tracked } = workers([spawner, pawn, other])
    const unit = new ChatEngineAssignmentWorkers(host)

    const first = await unit.resolveChildSessionOwner(PROJECT_ID, SPAWNER_THREAD_ID, SESSION_ID)
    const second = await unit.resolveChildSessionOwner(PROJECT_ID, SPAWNER_THREAD_ID, SESSION_ID)

    expect(first.threadId).toBe(PAWN_THREAD_ID)
    expect(second.threadId).toBe(PAWN_THREAD_ID)
    expect(tracked.has(SESSION_ID)).toBe(true)
  })

  it('accepts the pawn thread itself on a reopen', async () => {
    const { host } = workers([spawner, pawn, other])
    const unit = new ChatEngineAssignmentWorkers(host)

    const owner = await unit.resolveChildSessionOwner(PROJECT_ID, PAWN_THREAD_ID, SESSION_ID)

    expect(owner.threadId).toBe(PAWN_THREAD_ID)
  })

  it('still refuses an unrelated thread', async () => {
    const { host } = workers([spawner, pawn, other])
    const unit = new ChatEngineAssignmentWorkers(host)

    await expect(
      unit.resolveChildSessionOwner(PROJECT_ID, OTHER_THREAD_ID, SESSION_ID)
    ).rejects.toThrow('Sub-agent session does not belong to this thread')
  })
})
