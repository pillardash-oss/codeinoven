import { afterEach, describe, expect, it } from 'vitest'
import type { Database } from '../../../src/main/database/database'
import { ProjectRepo } from '../../../src/main/database/repositories/project-repo'
import { ThreadRepo } from '../../../src/main/database/repositories/thread-repo'
import {
  deriveEngineeringLifecycleSwitchState,
  EngineeringLifecycleEngine,
  normalizeLifecycleStages
} from '../../../src/lib/engines/engineering-lifecycle-engine'
import type { EngineeringLifecycleState } from '../../../src/lib/types'
import { createTestDb, destroyTestDb } from '../../main/database/test-helper'

const databases: Database[] = []

async function setup(): Promise<{ db: Database; lifecycle: EngineeringLifecycleEngine }> {
  const db = await createTestDb()
  databases.push(db)
  new ProjectRepo(db).upsert({
    id: 'project-1',
    name: 'Lifecycle project',
    source: 'local',
    path: '/tmp/lifecycle-project',
    providerId: 'openai',
    workflowId: 'default',
    threadLimit: 70,
    changeTrackingMode: 'manual',
    createdAt: 1,
    updatedAt: 1
  })
  new ThreadRepo(db).upsert({
    id: 'thread-1',
    projectId: 'project-1',
    providerId: 'openai',
    title: 'Lifecycle',
    titleSource: 'manual',
    status: 'created',
    pinned: false,
    archived: false,
    read: true,
    createdAt: 1,
    updatedAt: 1,
    lastActivity: 1,
    workingDirectory: '/tmp/lifecycle-project'
  })
  let now = 10
  let token = 0
  return {
    db,
    lifecycle: new EngineeringLifecycleEngine(db, {
      now: () => ++now,
      generateToken: () => `resume-${++token}`
    })
  }
}

afterEach(() => databases.splice(0).forEach(destroyTestDb))

describe('EngineeringLifecycleEngine', () => {
  it('enables each stage on its own, so nothing forces a Spec', () => {
    // Assignment decomposes an approved Spec when one exists and the thread
    // conversation otherwise, and Achievement judges the work against an
    // approved Spec when one exists and the captured goal otherwise, so neither
    // stage may drag Spec into the selection.
    expect(normalizeLifecycleStages(['assignment'])).toEqual(['assignment'])
    expect(normalizeLifecycleStages(['achievement'])).toEqual(['achievement'])
    // Achievement is a loop mode: it never drags Assignment in.
    expect(normalizeLifecycleStages(['achievement'])).not.toContain('assignment')
    expect(normalizeLifecycleStages(['prd', 'brainstorm'])).toEqual(['brainstorm', 'prd'])
  })

  it('derives every stage switch from the selected set', () => {
    const allStages: EngineeringLifecycleState = {
      projectId: 'p',
      threadId: 't',
      selection: 'brainstorm',
      selectedStages: ['brainstorm', 'prd', 'spec', 'assignment', 'achievement'],
      completedStages: [],
      updatedAt: 1
    }
    expect(deriveEngineeringLifecycleSwitchState(allStages, 'brainstorm')).toEqual({
      checked: true,
      disabled: false
    })
    expect(deriveEngineeringLifecycleSwitchState(allStages, 'achievement')).toEqual({
      checked: true,
      disabled: false
    })
    const prd: EngineeringLifecycleState = {
      projectId: 'p',
      threadId: 't',
      selection: 'prd',
      selectedStages: ['prd'],
      completedStages: [],
      updatedAt: 1
    }
    expect(deriveEngineeringLifecycleSwitchState(prd, 'prd')).toEqual({
      checked: true,
      disabled: false
    })
    expect(deriveEngineeringLifecycleSwitchState(prd, 'spec')).toEqual({
      checked: false,
      disabled: false
    })
  })

  it('does not mark history until the selected stage starts and never clears it', async () => {
    const { db, lifecycle } = await setup()
    expect(
      (await lifecycle.select('project-1', 'thread-1', { stages: ['spec'] })).startedAt
    ).toBeUndefined()
    const started = (await lifecycle.start('project-1', 'thread-1')).state
    expect(started).toMatchObject({
      selection: 'spec',
      selectedStages: ['spec'],
      activeStage: 'spec'
    })
    expect(started.startedAt).toBeTypeOf('number')
    const terminal = await lifecycle.advance('project-1', 'thread-1', {
      completedStage: 'spec',
      terminal: true
    })
    expect(terminal).toMatchObject({
      selection: 'none',
      selectedStages: ['spec'],
      completedStages: ['spec'],
      startedAt: started.startedAt
    })
    expect(await new EngineeringLifecycleEngine(db).get('project-1', 'thread-1')).toMatchObject({
      selection: 'none',
      startedAt: started.startedAt
    })
  })

  it('turns each completed manual circle off and ends terminally after the last stage', async () => {
    const { lifecycle } = await setup()
    await lifecycle.select('project-1', 'thread-1', { stages: ['brainstorm', 'prd'] })
    await lifecycle.start('project-1', 'thread-1')
    expect(await lifecycle.completeStage('project-1', 'thread-1', 'brainstorm')).toMatchObject({
      selection: 'prd',
      selectedStages: ['prd'],
      activeStage: undefined,
      completedStages: ['brainstorm']
    })
    await lifecycle.start('project-1', 'thread-1')
    expect(await lifecycle.completeStage('project-1', 'thread-1', 'prd')).toMatchObject({
      selection: 'none',
      activeStage: undefined,
      completedStages: ['brainstorm', 'prd']
    })
  })

  it('starts the earliest selected stage and advances a full selection in order', async () => {
    const { lifecycle } = await setup()
    await lifecycle.select('project-1', 'thread-1', {
      stages: ['brainstorm', 'prd', 'spec', 'assignment', 'achievement']
    })
    expect(await lifecycle.get('project-1', 'thread-1')).toMatchObject({
      selection: 'brainstorm',
      selectedStages: ['brainstorm', 'prd', 'spec', 'assignment', 'achievement']
    })
    await lifecycle.start('project-1', 'thread-1')
    expect(await lifecycle.get('project-1', 'thread-1')).toMatchObject({
      activeStage: 'brainstorm'
    })
    expect(await lifecycle.completeStage('project-1', 'thread-1', 'brainstorm')).toMatchObject({
      activeStage: 'prd',
      completedStages: ['brainstorm']
    })
    expect(await lifecycle.completeStage('project-1', 'thread-1', 'prd')).toMatchObject({
      activeStage: 'spec',
      completedStages: ['brainstorm', 'prd']
    })
    expect(await lifecycle.completeStage('project-1', 'thread-1', 'spec')).toMatchObject({
      activeStage: 'assignment'
    })
    expect(await lifecycle.completeStage('project-1', 'thread-1', 'assignment')).toMatchObject({
      activeStage: 'achievement'
    })
    expect(await lifecycle.completeStage('project-1', 'thread-1', 'achievement')).toMatchObject({
      selection: 'none',
      activeStage: undefined
    })
  })

  it('preserves startedAt after confirmed cancellation', async () => {
    const { lifecycle } = await setup()
    await lifecycle.select('project-1', 'thread-1', { stages: ['assignment'] })
    const started = (await lifecycle.start('project-1', 'thread-1')).state
    const cancelled = await lifecycle.cancel('project-1', 'thread-1')
    expect(cancelled).toMatchObject({
      selection: 'none',
      selectedStages: [],
      startedAt: started.startedAt
    })
  })

  it('resumes a persisted gate and treats replayed tokens as idempotent', async () => {
    const { db, lifecycle } = await setup()
    await lifecycle.select('project-1', 'thread-1', { stages: ['brainstorm', 'prd'] })
    await lifecycle.start('project-1', 'thread-1')
    const gated = await lifecycle.advance('project-1', 'thread-1', {
      completedStage: 'brainstorm',
      gate: 'brainstorm_finalization'
    })
    expect(gated).toMatchObject({
      selection: 'brainstorm',
      completedStages: ['brainstorm'],
      humanGate: 'brainstorm_finalization',
      resumeToken: 'resume-1'
    })
    const reopened = new EngineeringLifecycleEngine(db)
    expect(await reopened.get('project-1', 'thread-1')).toMatchObject({
      selection: 'brainstorm',
      completedStages: ['brainstorm'],
      humanGate: 'brainstorm_finalization',
      resumeToken: 'resume-1',
      startedAt: gated.startedAt
    })
    expect(
      await reopened.resume('project-1', 'thread-1', 'resume-1', 'continue', 'prd')
    ).toMatchObject({
      idempotent: false,
      state: { activeStage: 'prd' }
    })
    expect(
      await reopened.resume('project-1', 'thread-1', 'resume-1', 'continue', 'prd')
    ).toMatchObject({
      idempotent: true,
      state: { activeStage: 'prd' }
    })
  })

  it('keeps the failed stage selected and resumes it without duplicating history', async () => {
    const { db, lifecycle } = await setup()
    await lifecycle.select('project-1', 'thread-1', { stages: ['brainstorm'] })
    const started = (await lifecycle.start('project-1', 'thread-1')).state
    const failed = await lifecycle.fail('project-1', 'thread-1', 'Provider unavailable')

    expect(failed).toMatchObject({
      selection: 'brainstorm',
      activeStage: 'brainstorm',
      humanGate: 'terminal_failure',
      failure: 'Provider unavailable',
      resumeToken: 'resume-1',
      startedAt: started.startedAt
    })

    const reopened = new EngineeringLifecycleEngine(db)
    const retried = await reopened.retry('project-1', 'thread-1', 'resume-1')
    expect(retried).toMatchObject({
      selection: 'brainstorm',
      activeStage: 'brainstorm',
      startedAt: started.startedAt
    })
    expect(retried.humanGate).toBeUndefined()
    expect(retried.failure).toBeUndefined()
  })

  it('derives a single legacy selection into the multi-select set on read', async () => {
    const { db, lifecycle } = await setup()
    const dbConnection = db.raw()
    dbConnection
      .prepare(
        'INSERT INTO engineering_lifecycle(project_id, thread_id, selection, selected_stages_json, autopilot, completed_stages_json, updated_at) VALUES(?,?,?,?,?,?,?)'
      )
      .run('project-1', 'thread-1', 'prd', '[]', 0, '[]', 5)
    expect(await lifecycle.get('project-1', 'thread-1')).toMatchObject({
      selection: 'prd',
      selectedStages: ['prd']
    })
  })

  it('migrates a retired run_all row into every stage selected', async () => {
    const { db, lifecycle } = await setup()
    db.raw()
      .prepare(
        'INSERT INTO engineering_lifecycle(project_id, thread_id, selection, selected_stages_json, autopilot, completed_stages_json, updated_at) VALUES(?,?,?,?,?,?,?)'
      )
      .run('project-1', 'thread-1', 'run_all', '[]', 1, '[]', 5)
    expect(await lifecycle.get('project-1', 'thread-1')).toMatchObject({
      selection: 'brainstorm',
      selectedStages: ['brainstorm', 'prd', 'spec', 'assignment', 'achievement']
    })
  })

  it('restores the gated stage on a manual continue so the next step can complete it', async () => {
    const { lifecycle } = await setup()
    await lifecycle.select('project-1', 'thread-1', { stages: ['spec'] })
    await lifecycle.start('project-1', 'thread-1')
    const gated = await lifecycle.advance('project-1', 'thread-1', {
      completedStage: 'spec',
      gate: 'spec_approval'
    })
    expect(gated.humanGate).toBe('spec_approval')
    const resumed = await lifecycle.resume('project-1', 'thread-1', gated.resumeToken!, 'continue')
    // Manual continue re-enters the paused stage, so the renderer's next
    // completeStage can drive the circle to completion.
    expect(resumed).toMatchObject({
      idempotent: false,
      state: { activeStage: 'spec', humanGate: undefined }
    })
    expect(await lifecycle.completeStage('project-1', 'thread-1', 'spec')).toMatchObject({
      selection: 'none',
      activeStage: undefined,
      completedStages: ['spec']
    })
  })

  it('clears the permanent startedAt marker when a new selection replaces the old one', async () => {
    const { db, lifecycle } = await setup()
    await lifecycle.select('project-1', 'thread-1', { stages: ['spec'] })
    await lifecycle.start('project-1', 'thread-1')
    const timestamps: number[] = []
    timestamps.push((await lifecycle.get('project-1', 'thread-1'))?.startedAt as number)
    await lifecycle.completeStage('project-1', 'thread-1', 'spec')
    timestamps.push((await lifecycle.get('project-1', 'thread-1'))?.startedAt as number)
    expect(timestamps[0]).toBeTypeOf('number')
    expect(timestamps[1]).toBe(timestamps[0])
    await lifecycle.select('project-1', 'thread-1', { stages: ['brainstorm', 'spec'] })
    expect((await lifecycle.get('project-1', 'thread-1'))?.startedAt).toBeUndefined()
    const reopened = new EngineeringLifecycleEngine(db)
    expect((await reopened.get('project-1', 'thread-1'))?.startedAt).toBeUndefined()
  })
})
