import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: vi.fn((): unknown[] => []) },
  app: { isPackaged: false, getPath: () => tmpdir() },
  ipcMain: { handle: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false, isAsyncEncryptionAvailable: async () => false }
}))

import { createTestDb, destroyTestDb } from '../database/test-helper'
import { removeTempRoots } from '../../helpers/temp-root'
import type { Database } from '../../../src/main/database/database'
import { ProjectRepo } from '../../../src/main/database/repositories/project-repo'
import { StorageEngine } from '../../../src/main/storage/storage-engine'
import { ChatEngine } from '../../../src/main/chat/chat-engine'
import { ThreadManager } from '../../../src/lib/engines/thread-manager'
import type { AssignmentPlan, AssignmentPlanContent } from '../../../src/lib/types'

const PROJECT_ID = 'project-1'
const SETTINGS = {
  harnessId: 'pi',
  providerId: 'openai',
  modelId: 'gpt-5',
  thinkingLevel: 'medium',
  permissionLevel: 'auto_review',
  assignmentMode: false
} as const

function content(): AssignmentPlanContent {
  return {
    title: 'Fix the editor',
    summary: 'Fix the broken editor.',
    phases: [{ id: 'fix', title: 'Fix', description: 'Fix the editor.' }],
    tasks: [
      {
        id: 'editor-fix',
        phaseId: 'fix',
        title: 'Fix the editor toolbar',
        description: 'Restore the editor toolbar.',
        prompt: 'Restore the editor toolbar.',
        owner: 'worker',
        dependsOn: [],
        expectedFiles: ['src/editor.ts'],
        auditChecklist: ['Editor toolbar works'],
        status: 'planned'
      }
    ]
  }
}

const databases: Database[] = []
const roots: string[] = []
const originalConfigRoot = process.env['CODEINOVEN_CONFIG_ROOT']

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'codeinoven-assignment-draft-request-'))
  roots.push(root)
  process.env['CODEINOVEN_CONFIG_ROOT'] = root
})

afterEach(async () => {
  databases.splice(0).forEach(destroyTestDb)
  await removeTempRoots(roots.splice(0))
  if (originalConfigRoot === undefined) delete process.env['CODEINOVEN_CONFIG_ROOT']
  else process.env['CODEINOVEN_CONFIG_ROOT'] = originalConfigRoot
})

describe('requesting an Assignment draft', () => {
  it('formulates the draft instead of resolving the run promise with itself', async () => {
    const db = await createTestDb()
    databases.push(db)
    const root = roots[roots.length - 1] ?? tmpdir()
    const projectPath = join(root, 'project')
    new ProjectRepo(db).upsert({
      id: PROJECT_ID,
      name: 'Project',
      path: projectPath,
      source: 'local',
      providerId: 'openai',
      workflowId: 'default',
      threadLimit: 10,
      changeTrackingMode: 'manual',
      createdAt: 1,
      updatedAt: 1
    })
    const storage = new StorageEngine(join(root, 'config'))
    await storage.initialize()
    const engine = new ChatEngine(storage, db)
    const threads = new ThreadManager(db)
    const coordinator = await threads.createThread({
      projectId: PROJECT_ID,
      providerId: 'pi',
      title: 'Fix the editor',
      settings: SETTINGS,
      workingDirectory: projectPath
    })
    const plan: AssignmentPlan = {
      schemaVersion: 1,
      id: 'assignment-1',
      projectId: PROJECT_ID,
      coordinatorThreadId: coordinator.id,
      version: 1,
      status: 'draft',
      content: content(),
      provenance: { source: 'agent', actor: 'Sr. Engineer', createdAt: 1 },
      createdAt: 1,
      updatedAt: 1
    }
    const generate = vi
      .spyOn(engine.units['assignment'], 'createAssignmentDraftFromSource')
      .mockResolvedValue(plan)
    const autoStart = vi
      .spyOn(engine.units['assignment'], 'maybeAutoStartAssignment')
      .mockResolvedValue(false)

    const started = await engine.requestAssignmentDraft({
      projectId: PROJECT_ID,
      coordinatorThreadId: coordinator.id,
      settings: SETTINGS,
      sessionId: 'session-1'
    })

    expect(started).toEqual({ state: 'formulating' })
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
    await vi.waitFor(async () => {
      const thread = await threads.getThread(PROJECT_ID, coordinator.id)
      expect(thread?.status).not.toBe('planning')
    })
    const settled = await threads.getThread(PROJECT_ID, coordinator.id)
    expect(settled?.status).toBe('spec')
    expect(settled?.lastError).toBeUndefined()
    expect(engine.state.assignmentDraftFailures.has(`${PROJECT_ID}:${coordinator.id}`)).toBe(false)
    expect(autoStart).toHaveBeenCalledWith(PROJECT_ID, coordinator.id)
  })
})
