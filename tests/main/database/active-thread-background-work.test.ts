import { afterEach, describe, expect, it } from 'vitest'
import { createTestDb, destroyTestDb } from './test-helper'
import type { Database } from '../../../src/main/database/database'
import { ProjectRepo } from '../../../src/main/database/repositories/project-repo'
import { ThreadRepo } from '../../../src/main/database/repositories/thread-repo'
import { getActiveThreadProjects } from '../../../src/main/database/active-thread-report'
import type { Thread, ThreadSettings } from '../../../src/lib/types'

/**
 * A thread whose turn has ended but which still has a command running in the
 * background of its harness is work a quit or an update install kills, and its
 * completion is what wakes the thread. The close/update prompt therefore has to
 * name it, even though the row itself reads `completed`.
 */

const PROJECT_ID = 'background-project'
const PROJECT_PATH = '/work/background-project'

const settings: ThreadSettings = {
  harnessId: 'opencode',
  providerId: 'opencode',
  modelId: 'big-pickle',
  thinkingLevel: 'minimal',
  permissionLevel: 'full_access'
}

const databases: Database[] = []

afterEach(() => {
  databases.splice(0).forEach(destroyTestDb)
})

interface Seed {
  id: string
  status: Thread['status']
  title: string
}

async function seed(threads: readonly Seed[]): Promise<Database> {
  const db = await createTestDb()
  databases.push(db)
  new ProjectRepo(db).upsert({
    id: PROJECT_ID,
    name: 'Background project',
    path: PROJECT_PATH,
    source: 'local',
    providerId: 'opencode',
    workflowId: 'default',
    threadLimit: 10,
    changeTrackingMode: 'manual',
    createdAt: Date.now(),
    updatedAt: Date.now()
  })
  const repo = new ThreadRepo(db)
  for (const thread of threads) {
    repo.upsert({
      id: thread.id,
      projectId: PROJECT_ID,
      providerId: 'opencode',
      title: thread.title,
      titleSource: 'default',
      status: thread.status,
      pinned: false,
      archived: false,
      read: true,
      workingDirectory: PROJECT_PATH,
      sessionId: `ses_${thread.id}`,
      settings,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastActivity: Date.now()
    })
  }
  return db
}

describe('the close and update prompt', () => {
  it('says nothing about a settled thread with no background work', async () => {
    const db = await seed([{ id: 'thread-settled', status: 'completed', title: 'Done' }])
    expect(await getActiveThreadProjects(db)).toEqual([])
  })

  it('names a settled thread whose harness is still running a background command', async () => {
    const db = await seed([{ id: 'thread-settled', status: 'completed', title: 'Review shots' }])

    const report = await getActiveThreadProjects(db, () => [
      { projectId: PROJECT_ID, threadId: 'thread-settled' }
    ])

    expect(report).toHaveLength(1)
    expect(report[0]?.projectName).toBe('Background project')
    expect(report[0]?.threads).toEqual([
      {
        threadId: 'thread-settled',
        title: 'Review shots',
        status: 'executing',
        backgroundCommand: true
      }
    ])
  })

  it('lists a working thread once, even when it also holds background work', async () => {
    const db = await seed([{ id: 'thread-live', status: 'executing', title: 'Building' }])

    const report = await getActiveThreadProjects(db, () => [
      { projectId: PROJECT_ID, threadId: 'thread-live' }
    ])

    expect(report).toHaveLength(1)
    expect(report[0]?.threadCount).toBe(1)
    expect(report[0]?.threads[0]).toEqual({
      threadId: 'thread-live',
      title: 'Building',
      status: 'executing'
    })
  })

  it('ignores a background report for a thread that is not settled', async () => {
    const db = await seed([{ id: 'thread-failed', status: 'failed', title: 'Broke' }])

    expect(
      await getActiveThreadProjects(db, () => [
        { projectId: PROJECT_ID, threadId: 'thread-failed' }
      ])
    ).toEqual([])
  })
})
