import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { createTestDb, destroyTestDb } from '../../main/database/test-helper'
import { ProjectRepo } from '../../../src/main/database/repositories/project-repo'
import { StorageEngine } from '../../../src/main/storage/storage-engine'
import type { AssignmentPlanContent } from '../../../src/lib/types'
import type { Database } from '../../../src/main/database/database'
import { ThreadManager } from '../../../src/lib/engines/thread-manager'
import { AssignmentEngine } from '../../../src/lib/engines/assignment-engine'
import {
  CUSTOM_WORKER_NAMES_FILE,
  FALLBACK_WORKER_NAMES,
  WORKER_NAMES_FILE
} from '../../../src/lib/assignment/worker-names'

const SETTINGS = {
  harnessId: 'codex',
  providerId: 'openai',
  modelId: 'gpt-5.6',
  thinkingLevel: 'medium',
  permissionLevel: 'full_access',
  assignmentMode: true
} as const

function content(): AssignmentPlanContent {
  return {
    title: 'Sparkling water website',
    summary: 'Build the site in dependency order.',
    phases: [
      {
        id: 'bootstrap',
        title: 'Bootstrap',
        description: 'Set up the foundation.'
      },
      {
        id: 'pages',
        title: 'Pages',
        description: 'Build the pages.'
      }
    ],
    tasks: [
      {
        id: 'setup',
        phaseId: 'bootstrap',
        title: 'Set up project',
        description: 'Initialize the project.',
        prompt: 'Initialize the project.',
        owner: 'senior',
        dependsOn: [],
        expectedFiles: ['package.json'],
        auditChecklist: ['Project installs'],
        status: 'planned'
      },
      {
        id: 'design',
        phaseId: 'bootstrap',
        title: 'Set up design guide',
        description: 'Create shared styles.',
        prompt: 'Create the design guide.',
        owner: 'worker',
        dependsOn: ['setup'],
        expectedFiles: ['src/app.css'],
        auditChecklist: ['Shared colors are defined'],
        status: 'planned'
      },
      {
        id: 'home',
        phaseId: 'pages',
        title: 'Create homepage',
        description: 'Create the homepage.',
        prompt: 'Create the homepage.',
        owner: 'worker',
        dependsOn: ['design'],
        expectedFiles: ['src/routes/+page.svelte'],
        auditChecklist: ['Homepage renders'],
        status: 'planned'
      }
    ]
  }
}

describe('AssignmentEngine', () => {
  let db: Database
  let root: string
  let projectPath: string
  let storage: StorageEngine
  let coordinatorId: string

  beforeEach(async () => {
    db = await createTestDb()
    root = await mkdtemp(join(tmpdir(), 'cio-assignment-'))
    projectPath = join(root, 'project')
    storage = new StorageEngine(join(root, 'config'))
    await storage.initialize()
    new ProjectRepo(db).upsert({
      id: 'project-1',
      name: 'Website',
      path: projectPath,
      source: 'local',
      providerId: 'openai',
      workflowId: 'default',
      threadLimit: 70,
      changeTrackingMode: 'manual',
      createdAt: 1,
      updatedAt: 1
    })
    const coordinator = await new ThreadManager(db).createThread({
      projectId: 'project-1',
      providerId: 'openai',
      title: 'Sparkling water website',
      settings: SETTINGS,
      workingDirectory: projectPath
    })
    coordinatorId = coordinator.id
    db.run(
      'INSERT INTO spec_versions(spec_id, version, project_id, thread_id, data, created_at) VALUES(?,?,?,?,?,?)',
      'spec-1',
      1,
      'project-1',
      coordinatorId,
      '{}',
      1
    )
  })

  afterEach(async () => {
    destroyTestDb(db)
    await rm(root, { recursive: true, force: true })
  })

  it('activates, keeps the coordinator steerable and scopes it', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: content(),
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })

    const activated = await engine.activate('project-1', coordinatorId)
    const coordinator = await new ThreadManager(db).getThread('project-1', coordinatorId)

    expect(activated.status).toBe('approved')
    expect(activated.content.tasks.map((task) => task.status)).toEqual([
      'ready',
      'blocked',
      'blocked'
    ])
    expect(coordinator?.userInputLocked).toBe(false)
    expect(coordinator?.assignmentRole).toBe('coordinator')
    // Engaging Assignment never pins the coordinator: pinning is the user's
    // call, and a coordinator parked for review is already protected from
    // automatic eviction by its `spec` status.
    expect(coordinator?.pinned).toBe(false)
    // The coordinator keeps its workspace scope; orchestration no longer
    // moves threads into a dedicated assignment bucket.
    expect(coordinator?.scopeBucketId).toBe('default')
    expect(activated.scopeBucketId).toBe('default')

    const firstSnapshot = await engine.claimCoordinatorSnapshot(activated.id)
    const restartedEngine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'unused'
    )
    expect(firstSnapshot).toMatch(/^[a-f0-9]{64}$/u)
    expect(await restartedEngine.claimCoordinatorSnapshot(activated.id)).toBeNull()

    await engine.assignTask(activated.id, 'setup', 'assign-setup')
    expect(await restartedEngine.claimCoordinatorSnapshot(activated.id)).not.toBeNull()
    await restartedEngine.rememberCoordinatorSnapshot(activated.id)
    expect(await engine.claimCoordinatorSnapshot(activated.id)).toBeNull()

    await engine.submitTaskTestEvidence(
      activated.id,
      'setup',
      coordinatorId,
      'baseline',
      'baseline passed',
      'setup-baseline'
    )
    await engine.submitTaskTestEvidence(
      activated.id,
      'setup',
      coordinatorId,
      'check',
      'final check passed',
      'setup-check'
    )
    const reported = await engine.reportTask(
      activated.id,
      'setup',
      coordinatorId,
      {
        status: 'ready_for_audit',
        summary: 'Senior-owned setup is ready.',
        evidence: ['Baseline and final check passed.'],
        reportedAt: 100
      },
      'report-setup'
    )
    expect(reported.task?.status).toBe('reported')
  })

  it('preserves a coordinator that already works inside another scope', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    const threads = new ThreadManager(db)
    await threads.updateThread('project-1', coordinatorId, {
      scopeBucketId: 'scope-managed-1'
    })
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: content(),
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    const activated = await engine.activate('project-1', coordinatorId)
    expect(activated.scopeBucketId).toBe('scope-managed-1')
    const coordinator = await threads.getThread('project-1', coordinatorId)
    expect(coordinator?.scopeBucketId).toBe('scope-managed-1')
    // No dedicated orchestration bucket is created on the board.
    const board = JSON.parse(
      (db.get<{ data: string }>('SELECT data FROM scope_boards WHERE project_id=?', 'project-1')
        ?.data ?? '{}') as string
    ) as { buckets?: { id: string }[] }
    for (const bucket of board.buckets ?? []) {
      expect(bucket.id.startsWith('assignment-')).toBe(false)
    }
  })

  it('rebinds a draft assignment to a revised specification', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: content(),
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    db.run(
      'INSERT INTO spec_versions(spec_id, version, project_id, thread_id, data, created_at) VALUES(?,?,?,?,?,?)',
      'spec-1',
      2,
      'project-1',
      coordinatorId,
      '{}',
      2
    )
    const revisedContent = {
      ...content(),
      summary: 'Use the corrected execution graph.'
    }

    const synced = await engine.syncDraftToSpec(
      'project-1',
      coordinatorId,
      'spec-1',
      2,
      revisedContent,
      { source: 'agent', actor: 'Sr. Engineer' }
    )

    expect(synced.version).toBe(2)
    expect(synced.specVersion).toBe(2)
    expect(synced.content.summary).toBe('Use the corrected execution graph.')
    expect(synced.provenance.parentVersion).toBe(1)
  })

  it('assigns durable workers idempotently and disables engineering mode', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1',
      () => 0
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: {
        ...content(),
        tasks: content().tasks.map((task) =>
          task.id === 'design' ? { ...task, dependsOn: [] } : task
        )
      },
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)
    const persistedDefaultNames: unknown = JSON.parse(
      await readFile(join(root, 'config', WORKER_NAMES_FILE), 'utf-8')
    )
    expect(Array.isArray(persistedDefaultNames)).toBe(true)
    expect(persistedDefaultNames).toContain('aaron')
    await storage.saveCustomWorkerNames(['zipporah'])
    // A worker no longer has a global default to inherit: the task's own model is
    // the only thing that can replace the coordinator's harness, account and model.
    await storage.saveConfig(await storage.getConfig())

    const selectedModel = {
      harnessId: 'opencode',
      providerId: 'openai',
      modelId: 'gpt-5.6-mini',
      thinkingLevel: 'low' as const
    }
    const updatedBeforeAssignment = await engine.updateUnlinkedWorkerModel(
      'project-1',
      coordinatorId,
      'design',
      selectedModel
    )
    expect(
      updatedBeforeAssignment.content.tasks.find((task) => task.id === 'design')?.model
    ).toEqual(selectedModel)

    const first = await engine.assignTask('assignment-1', 'design', 'operation-1')
    const repeated = await engine.assignTask('assignment-1', 'design', 'operation-1')

    expect(await storage.getWorkerNames()).toHaveLength(10)
    expect(first.thread?.title).toBe('wrk-zipporah: Set up design guide')
    expect(first.thread?.settings?.assignmentMode).toBe(false)
    expect(first.thread?.settings).toMatchObject({
      harnessId: 'opencode',
      providerId: 'openai',
      modelId: 'gpt-5.6-mini',
      thinkingLevel: 'low'
    })
    expect(first.thread?.assignmentTaskId).toBe('design')
    expect(repeated.thread?.id).toBe(first.thread?.id)
    expect(repeated.idempotent).toBe(true)
    await expect(
      engine.updateUnlinkedWorkerModel('project-1', coordinatorId, 'design', selectedModel)
    ).rejects.toThrow('already been assigned')
    await Promise.all([
      rm(join(root, 'config', WORKER_NAMES_FILE), { force: true }),
      rm(join(root, 'config', CUSTOM_WORKER_NAMES_FILE), { force: true })
    ])
    expect(await storage.getWorkerNames()).toEqual(FALLBACK_WORKER_NAMES)
    await expect(
      engine.reportTask(
        'assignment-1',
        'design',
        first.thread?.id ?? '',
        {
          status: 'ready_for_audit',
          summary: 'Ready',
          evidence: ['Checks passed'],
          reportedAt: 100
        },
        'report-without-test-evidence'
      )
    ).rejects.toThrow('baseline and check')
    const checklist = await readFile(
      join(
        projectPath,
        '.cio/specs/sparkling-water-website/tasks',
        first.thread?.id ?? '',
        'audit-checklist.md'
      ),
      'utf-8'
    )
    expect(checklist).toContain('Shared colors are defined')
  })

  it('lets the coordinator rework an attention report in the same durable worker thread', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: {
        ...content(),
        tasks: content().tasks.map((task) =>
          task.id === 'design' ? { ...task, dependsOn: [] } : task
        )
      },
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)

    const assigned = await engine.assignTask('assignment-1', 'design', 'assign-design')
    const workerThreadId = assigned.thread?.id ?? ''
    const testEvidencePath = join(
      projectPath,
      '.cio/specs/sparkling-water-website/tasks',
      workerThreadId,
      'test'
    )
    await mkdir(testEvidencePath, { recursive: true })
    await Promise.all([
      writeFile(join(testEvidencePath, 'baseline.txt'), 'baseline passed'),
      writeFile(join(testEvidencePath, 'check.txt'), 'final check passed')
    ])
    await engine.reportTask(
      'assignment-1',
      'design',
      workerThreadId,
      {
        status: 'blocked',
        summary: 'The shared token contract needs correction.',
        evidence: ['bun run check failed'],
        reportedAt: 100
      },
      'report-design'
    )
    const reviewed = await engine.reviewTask(
      'assignment-1',
      'design',
      coordinatorId,
      {
        decision: 'rework',
        checklistResults: [
          {
            item: 'Shared colors are defined',
            passed: false,
            evidence: 'The token contract is incomplete.'
          }
        ],
        notes: 'Correct the token contract and rerun the check.',
        reviewedAt: 100
      },
      'review-design'
    )
    const reassigned = await engine.assignTask('assignment-1', 'design', 'reassign-design')

    expect(reviewed.task?.status).toBe('rework')
    expect(reassigned.thread?.id).toBe(workerThreadId)
    expect(reassigned.task?.status).toBe('running')
    expect(reassigned.task?.report).toBeUndefined()
    expect(reassigned.task?.review).toBeUndefined()
  })

  it('creates one durable linked auditor after Assignment completion', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1',
      () => 0
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: content(),
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)
    await expect(engine.ensureAuditorThread('project-1', coordinatorId, SETTINGS)).rejects.toThrow(
      'only after the Assignment completes'
    )

    const active = await engine.getActive('project-1', coordinatorId)
    if (!active) throw new Error('Assignment should be active')
    db.run(
      'UPDATE assignment_workflow SET status=? WHERE project_id=? AND coordinator_thread_id=?',
      'completed',
      'project-1',
      coordinatorId
    )
    db.run(
      'UPDATE assignment_versions SET data=? WHERE assignment_id=? AND version=?',
      JSON.stringify({ ...active, status: 'completed', completedAt: 100, updatedAt: 100 }),
      active.id,
      active.version
    )

    const first = await engine.ensureAuditorThread('project-1', coordinatorId, SETTINGS)
    const second = await engine.ensureAuditorThread('project-1', coordinatorId, SETTINGS)
    const completed = await engine.getActive('project-1', coordinatorId)

    expect(first.id).toBe(second.id)
    expect(first.title).toBe('audit-aaron: Sparkling water website')
    expect(first.assignmentId).toBe('assignment-1')
    expect(first.assignmentRole).toBeUndefined()
    expect(first.coordinatorThreadId).toBe(coordinatorId)
    // The auditor inherits the coordinator's preserved workspace scope.
    expect(first.scopeBucketId).toBe('default')
    expect(first.workingDirectory).toBe(projectPath)
    expect(first.settings).toMatchObject({
      permissionLevel: 'auto_review',
      assignmentMode: false,
      loopMode: false
    })
    expect(completed?.auditorThreadId).toBe(first.id)
  })

  it('persists audited completion and enables post-audit rework workloads', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1',
      () => 0
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: content(),
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)
    const active = await engine.getActive('project-1', coordinatorId)
    if (!active) throw new Error('Assignment should be active')
    const completedPlan = {
      ...active,
      status: 'completed' as const,
      completedAt: 100,
      auditCycle: { status: 'available' as const, availableAt: 100 },
      content: {
        ...active.content,
        tasks: active.content.tasks.map((task) => ({
          ...task,
          status: 'completed' as const,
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
      'project-1',
      coordinatorId
    )
    db.run(
      'UPDATE assignment_versions SET data=? WHERE assignment_id=? AND version=?',
      JSON.stringify(completedPlan),
      active.id,
      active.version
    )

    const running = await engine.beginAuditCycle('project-1', coordinatorId)
    const reportReady = await engine.reportAuditCycle('project-1', coordinatorId, 'audit-1', 1)

    expect(running.auditCycle?.status).toBe('running')
    expect(reportReady.auditCycle).toMatchObject({
      status: 'report_ready',
      reportId: 'audit-1',
      reportVersion: 1
    })
    const dismissed = await engine.dismissAuditOffer('project-1', coordinatorId)
    expect(dismissed.auditCycle?.status).toBe('available')
    expect(dismissed.auditCycle?.reportId).toBe('audit-1')
    expect(dismissed.auditCycle?.offerDismissedAt).toBe(100)
    const available = await engine.restoreAuditOffer('project-1', coordinatorId)
    expect(available.auditCycle?.status).toBe('available')
    expect(available.auditCycle?.offerDismissedAt).toBeUndefined()
    await engine.beginAuditCycle('project-1', coordinatorId)
    const reaudited = await engine.reportAuditCycle('project-1', coordinatorId, 'audit-2', 2)
    const accepted = await engine.completeAuditCycle('project-1', coordinatorId)
    expect(accepted.status).toBe('completed')
    expect(accepted.auditCycle?.status).toBe('completed')

    db.run(
      'UPDATE assignment_versions SET data=? WHERE assignment_id=? AND version=?',
      JSON.stringify({ ...accepted, auditCycle: { ...reaudited.auditCycle } }),
      active.id,
      active.version
    )
    const reworking = await engine.beginAuditRework('project-1', coordinatorId)
    expect(reworking.version).toBe(1)
    expect(reworking.status).toBe('completed')
    expect(reworking.auditCycle?.status).toBe('reworking')

    const reopened = await engine.reopenCompletedTask('project-1', coordinatorId, 'design')
    expect(reopened.status).toBe('running')
    const reopenedDesign = reopened.content.tasks.find((task) => task.id === 'design')
    expect(reopenedDesign).toMatchObject({
      status: 'rework',
      workKind: 'rework',
      reworkCycle: 1
    })
    expect(reopenedDesign?.report).toBeUndefined()
    expect(reopenedDesign?.review).toBeUndefined()
  })

  it('reopens a completed task from a finished Assignment and re-dispatches it to the same worker', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: {
        ...content(),
        tasks: content()
          .tasks.filter((task) => task.id === 'design')
          .map((task) => ({ ...task, dependsOn: [] }))
      },
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)
    const assigned = await engine.assignTask('assignment-1', 'design', 'assign-design')
    const workerThreadId = assigned.thread?.id
    if (!workerThreadId) throw new Error('Assignment worker thread was not created')
    const active = await engine.getActive('project-1', coordinatorId)
    if (!active) throw new Error('Assignment should be active')
    const completedPlan = {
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
      'project-1',
      coordinatorId
    )
    db.run(
      'UPDATE assignment_versions SET status=?, data=? WHERE assignment_id=? AND version=?',
      'completed',
      JSON.stringify(completedPlan),
      active.id,
      active.version
    )

    const reopened = await engine.reopenCompletedTask('project-1', coordinatorId, 'design')
    expect(reopened.status).toBe('running')
    expect(reopened.auditCycle).toBeUndefined()
    const reopenedDesign = reopened.content.tasks.find((task) => task.id === 'design')
    expect(reopenedDesign).toMatchObject({
      status: 'rework',
      workKind: 'rework',
      threadId: workerThreadId
    })
    expect(reopenedDesign?.report).toBeUndefined()
    expect(reopenedDesign?.review).toBeUndefined()

    const reassigned = await engine.assignTask('assignment-1', 'design', 'assign-rework')
    expect(reassigned.task?.status).toBe('running')
    expect(reassigned.task?.threadId).toBe(workerThreadId)
    expect(reassigned.thread?.id).toBe(workerThreadId)
  })

  it('adds independent follow-up tasks to a running Assignment without a new sign-off', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: {
        ...content(),
        tasks: content()
          .tasks.filter((task) => task.id === 'design')
          .map((task) => ({ ...task, dependsOn: [] }))
      },
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)
    await engine.assignTask('assignment-1', 'design', 'assign-design')

    const added = await engine.appendFollowUpTask('project-1', coordinatorId, {
      id: 'dark-mode',
      phaseId: 'pages',
      title: 'Support dark mode',
      description: 'Add the dark theme.',
      prompt: 'Implement the dark theme.',
      owner: 'worker',
      dependsOn: [],
      expectedFiles: ['src/theme.css'],
      auditChecklist: ['Dark mode works']
    })
    await engine.appendFollowUpTask('project-1', coordinatorId, {
      id: 'logo',
      phaseId: 'pages',
      title: 'Design the logo',
      description: 'Create the product logo.',
      prompt: 'Design the product logo.',
      owner: 'worker',
      dependsOn: [],
      expectedFiles: ['src/logo.svg'],
      auditChecklist: ['Logo exists']
    })
    const withDependent = await engine.appendFollowUpTask('project-1', coordinatorId, {
      id: 'use-logo',
      phaseId: 'pages',
      title: 'Place the logo',
      description: 'Use the logo in the header.',
      prompt: 'Add the logo to the header.',
      owner: 'worker',
      dependsOn: ['logo'],
      expectedFiles: ['src/header.svelte'],
      auditChecklist: ['Header shows the logo']
    })

    expect(added.status).toBe('running')
    expect(added.content.tasks.find((task) => task.id === 'dark-mode')).toMatchObject({
      status: 'ready',
      workKind: 'initial'
    })
    expect(added.content.tasks.find((task) => task.id === 'dark-mode')?.reworkCycle).toBeUndefined()
    expect(withDependent.content.tasks.find((task) => task.id === 'use-logo')).toMatchObject({
      status: 'blocked',
      workKind: 'initial'
    })

    const dispatched = await engine.assignTask('assignment-1', 'dark-mode', 'assign-dark-mode')
    expect(dispatched.task?.status).toBe('running')
    expect(dispatched.task?.threadId).toBeTruthy()
    expect(dispatched.thread?.assignmentRole).toBe('worker')
  })

  it('adds a new task over files a completed task already delivered', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: {
        ...content(),
        tasks: content()
          .tasks.filter((task) => task.id === 'design')
          .map((task) => ({ ...task, dependsOn: [] }))
      },
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)
    const active = await engine.getActive('project-1', coordinatorId)
    if (!active) throw new Error('Assignment should be active')
    const completedPlan = {
      ...active,
      status: 'completed' as const,
      completedAt: 100,
      auditCycle: { status: 'available' as const, availableAt: 100 },
      content: {
        ...active.content,
        tasks: active.content.tasks.map((task) => ({
          ...task,
          status: 'completed' as const,
          completedAt: 100
        }))
      }
    }
    db.run(
      'UPDATE assignment_workflow SET status=? WHERE project_id=? AND coordinator_thread_id=?',
      'completed',
      'project-1',
      coordinatorId
    )
    db.run(
      'UPDATE assignment_versions SET status=?, data=? WHERE assignment_id=? AND version=?',
      'completed',
      JSON.stringify(completedPlan),
      active.id,
      active.version
    )

    const added = await engine.appendFollowUpTask('project-1', coordinatorId, {
      id: 'theme-refresh',
      phaseId: 'pages',
      title: 'Refresh the theme',
      description: 'Extend the shared styles with a dark theme.',
      prompt: 'Update the shared styles for dark mode.',
      owner: 'worker',
      dependsOn: [],
      expectedFiles: ['src/app.css'],
      auditChecklist: ['Dark theme tokens are defined']
    })

    expect(added.status).toBe('running')
    expect(added.auditCycle).toBeUndefined()
    expect(added.content.tasks.find((task) => task.id === 'theme-refresh')).toMatchObject({
      status: 'ready',
      workKind: 'initial'
    })
  })

  it('re-dispatches a failed worker task to its existing worker thread', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: {
        ...content(),
        tasks: content().tasks.map((task) =>
          task.id === 'design' ? { ...task, dependsOn: [] } : task
        )
      },
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)

    const first = await engine.assignTask('assignment-1', 'design', 'assign-design')
    const firstThreadId = first.thread?.id ?? ''

    await engine.reportTask(
      'assignment-1',
      'design',
      firstThreadId,
      { status: 'failed', summary: 'crashed', evidence: [], reportedAt: 100 },
      'report-fail'
    )
    const failed = await engine.reviewTask(
      'assignment-1',
      'design',
      coordinatorId,
      {
        decision: 'fail',
        checklistResults: [
          { item: 'Shared colors are defined', passed: false, evidence: 'missing' }
        ],
        notes: 'Worker crashed; re-dispatch.',
        reviewedAt: 100
      },
      'review-fail'
    )
    expect(failed.task?.status).toBe('failed')

    const redispatch = await engine.assignTask('assignment-1', 'design', 'redispatch')
    expect(redispatch.task?.status).toBe('running')
    expect(redispatch.task?.report).toBeUndefined()
    expect(redispatch.task?.review).toBeUndefined()
    expect(redispatch.task?.threadId).toBe(firstThreadId)
    expect(redispatch.thread?.id).toBe(firstThreadId)
    expect(redispatch.thread?.assignmentTaskId).toBe('design')

    const kept = await new ThreadManager(db).getThread('project-1', firstThreadId)
    expect(kept?.assignmentId).toBe('assignment-1')
    expect(kept?.assignmentRole).toBe('worker')
    expect(kept?.assignmentTaskId).toBe('design')
    expect(kept?.coordinatorThreadId).toBe(coordinatorId)
  })

  it('creates a fresh worker thread when the failed task worker thread was evicted', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: {
        ...content(),
        tasks: content().tasks.map((task) =>
          task.id === 'design' ? { ...task, dependsOn: [] } : task
        )
      },
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)

    const first = await engine.assignTask('assignment-1', 'design', 'assign-design')
    const firstThreadId = first.thread?.id ?? ''
    await engine.reportTask(
      'assignment-1',
      'design',
      firstThreadId,
      { status: 'failed', summary: 'crashed', evidence: [], reportedAt: 100 },
      'report-fail'
    )
    await engine.reviewTask(
      'assignment-1',
      'design',
      coordinatorId,
      {
        decision: 'fail',
        checklistResults: [
          { item: 'Shared colors are defined', passed: false, evidence: 'missing' }
        ],
        notes: 'Worker crashed; re-dispatch.',
        reviewedAt: 100
      },
      'review-fail'
    )
    db.run('DELETE FROM threads WHERE id = ?', firstThreadId)

    const redispatch = await engine.assignTask('assignment-1', 'design', 'redispatch')
    expect(redispatch.task?.status).toBe('running')
    expect(redispatch.task?.threadId).toBeTruthy()
    expect(redispatch.task?.threadId).not.toBe(firstThreadId)
    expect(redispatch.thread?.id).toBe(redispatch.task?.threadId)
    expect(redispatch.thread?.assignmentTaskId).toBe('design')
  })

  it('lets the coordinator re-review a failed task as rework', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: {
        ...content(),
        tasks: content().tasks.map((task) =>
          task.id === 'design' ? { ...task, dependsOn: [] } : task
        )
      },
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)
    const assigned = await engine.assignTask('assignment-1', 'design', 'assign-design')
    await engine.reportTask(
      'assignment-1',
      'design',
      assigned.thread?.id ?? '',
      { status: 'failed', summary: 'crashed', evidence: [], reportedAt: 100 },
      'report-fail'
    )
    await engine.reviewTask(
      'assignment-1',
      'design',
      coordinatorId,
      {
        decision: 'fail',
        checklistResults: [],
        notes: 'crash',
        reviewedAt: 100
      },
      'review-fail'
    )
    const rework = await engine.reviewTask(
      'assignment-1',
      'design',
      coordinatorId,
      {
        decision: 'rework',
        checklistResults: [
          { item: 'Shared colors are defined', passed: false, evidence: 'missing' }
        ],
        notes: 'Re-dispatch after crash.',
        reviewedAt: 101
      },
      'review-rework'
    )
    expect(rework.task?.status).toBe('rework')
    const reassigned = await engine.assignTask('assignment-1', 'design', 'reassign')
    expect(reassigned.task?.status).toBe('running')
  })

  it('persists and restores Assignment API capability tokens across engine instances', async () => {
    const engine = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'assignment-1'
    )
    await engine.createDraft({
      projectId: 'project-1',
      coordinatorThreadId: coordinatorId,
      specId: 'spec-1',
      specVersion: 1,
      content: content(),
      provenance: { source: 'agent', actor: 'Sr. Engineer' }
    })
    await engine.activate('project-1', coordinatorId)

    engine.saveApiPort(54916)
    expect(await engine.loadApiPort()).toBe(54916)
    engine.saveApiCapability('token-a', {
      role: 'worker',
      assignmentId: 'assignment-1',
      threadId: 'thread-1',
      taskId: 'design'
    })
    engine.saveApiCapability('token-b', {
      role: 'coordinator',
      assignmentId: 'assignment-1',
      threadId: coordinatorId
    })

    const restarted = new AssignmentEngine(
      storage,
      db,
      () => 100,
      () => 'unused'
    )
    expect(await restarted.loadApiPort()).toBe(54916)
    const restored = await restarted.loadApiCapabilities()
    expect(restored.get('token-a')).toEqual({
      role: 'worker',
      assignmentId: 'assignment-1',
      threadId: 'thread-1',
      taskId: 'design'
    })
    expect(restored.get('token-b')).toEqual({
      role: 'coordinator',
      assignmentId: 'assignment-1',
      threadId: coordinatorId
    })
    restarted.removeApiCapabilitiesForAssignment('assignment-1')
    expect((await restarted.loadApiCapabilities()).size).toBe(0)
  })
})
