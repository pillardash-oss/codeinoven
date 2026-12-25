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
import type { AssignmentPlanContent } from '../../../src/lib/types'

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
const engines: ChatEngine[] = []
const roots: string[] = []
const originalConfigRoot = process.env['CODEINOVEN_CONFIG_ROOT']

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'codeinoven-coordinator-completed-'))
  roots.push(root)
  process.env['CODEINOVEN_CONFIG_ROOT'] = root
})

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    if (engine.state.assignmentApiServer) {
      await new Promise<void>((resolve) => {
        engine.state.assignmentApiServer?.close(() => resolve())
      })
      engine.state.assignmentApiServer = null
    }
  }
  databases.splice(0).forEach(destroyTestDb)
  await removeTempRoots(roots.splice(0))
  if (originalConfigRoot === undefined) delete process.env['CODEINOVEN_CONFIG_ROOT']
  else process.env['CODEINOVEN_CONFIG_ROOT'] = originalConfigRoot
})

describe('coordinator turn on a completed Assignment', () => {
  it('starts the Assignment API and carries the live address and key to the coordinator', async () => {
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
    engines.push(engine)
    const threads = new ThreadManager(db)
    const coordinator = await threads.createThread({
      projectId: PROJECT_ID,
      providerId: 'pi',
      title: 'Fix the editor',
      settings: SETTINGS,
      workingDirectory: projectPath
    })
    const draft = await engine.state.assignmentEngine.createDraft({
      projectId: PROJECT_ID,
      coordinatorThreadId: coordinator.id,
      content: content(),
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.state.assignmentEngine.activate(PROJECT_ID, coordinator.id)
    const active = await engine.state.assignmentEngine.getActive(PROJECT_ID, coordinator.id)
    if (!active) throw new Error('Assignment should be active')
    const completed = {
      ...active,
      status: 'completed' as const,
      completedAt: 100,
      auditCycle: { status: 'available' as const, availableAt: 100 },
      content: {
        ...active.content,
        tasks: active.content.tasks.map((task) => ({
          ...task,
          status: 'completed' as const,
          completedAt: 100,
          report: {
            status: 'ready_for_audit' as const,
            summary: 'Done.',
            evidence: ['baseline', 'check'],
            reportedAt: 100
          },
          review: {
            decision: 'pass' as const,
            checklistResults: [],
            notes: 'Passed.',
            reviewedAt: 100
          }
        }))
      }
    }
    db.run(
      'UPDATE assignment_workflow SET status=? WHERE project_id=? AND coordinator_thread_id=?',
      'completed',
      PROJECT_ID,
      coordinator.id
    )
    db.run(
      'UPDATE assignment_versions SET status=?, data=? WHERE assignment_id=? AND version=?',
      'completed',
      JSON.stringify(completed),
      draft.id,
      active.version
    )
    db.run(
      'UPDATE threads SET assignment_id=?, assignment_role=? WHERE id=?',
      draft.id,
      'coordinator',
      coordinator.id
    )
    const thread = await threads.getThread(PROJECT_ID, coordinator.id)
    const prompt = await engine.units['assignment'].assignmentCoordinatorUserTurnPrompt(
      thread,
      'user'
    )

    expect(prompt).toContain('Assignment coordinator delegation policy:')
    expect(prompt).toContain('This Assignment is completed')
    expect(prompt).toContain(`"assignmentId": "${draft.id}"`)
    expect(prompt).toContain('API base URL: http://127.0.0.1:')
    expect(prompt).toContain('Authorization header: Bearer $CIO_ASSIGNMENT_API_TOKEN')
    expect(prompt).toContain('CIO_ASSIGNMENT_API_URL')
    expect(engine.state.assignmentApiServer).not.toBeNull()
    const environment = await engine.units['assignment-run'].turnEnvironment({
      projectId: PROJECT_ID,
      threadId: coordinator.id,
      projectPath
    })
    expect(environment['CIO_ASSIGNMENT_API_URL']).toBe(engine.state.assignmentApiBaseUrl)
    expect(environment['CIO_ASSIGNMENT_API_TOKEN']).toMatch(/^[a-f0-9]{64}$/u)
    expect(prompt).not.toContain(environment['CIO_ASSIGNMENT_API_TOKEN'] as string)
  })
})
