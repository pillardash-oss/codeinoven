import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  CheckpointManager,
  MAX_CHECKPOINT_FAILURE_LENGTH,
  type TurnCheckpoint
} from '../../src/main/storage/checkpoint-manager'
import type { Database } from '../../src/main/database/database'
import { ChatEngineUtilitiesTools } from '../../src/main/chat/chat-engine/chat-engine-utilities-tools'
import type { ChatEngine } from '../../src/main/chat/chat-engine'
import type { SessionInfo } from '../../src/main/chat/chat-engine/chat-engine-types'
import type { AgentPart, FileChangeSource } from '../../src/lib/types'
import { getConfigRoot } from '../../src/lib/utils'
import { threadTurnJournalPath } from '../../src/lib/thread-storage-paths'
import { createTestDb, destroyTestDb } from './database/test-helper'

const temporaryPaths: string[] = []
const testDatabases: Database[] = []

async function temporaryDirectory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  temporaryPaths.push(path)
  return path
}

afterEach(async () => {
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  )
  for (const database of testDatabases.splice(0)) destroyTestDb(database)
})

async function testCheckpointManager(): Promise<CheckpointManager> {
  const database = await createTestDb()
  testDatabases.push(database)
  return new CheckpointManager(database)
}

/** The write evidence a real editing turn records for one path. */
function claimedSource(path: string): FileChangeSource {
  return {
    tool: 'edit',
    toolPartId: `part-${path}`,
    messageId: `message-${path}`,
    callId: `call-${path}`,
    status: 'completed',
    verification: 'tool-target-and-content'
  }
}

describe('CheckpointManager', () => {
  it('persists a turn diff and selectively rolls it back', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'existing.txt'), 'before', 'utf-8')

    const before = await manager.beginTurn('project1', 'thread1', projectRoot, 'Test turn', false)
    await writeFile(join(projectRoot, 'existing.txt'), 'after', 'utf-8')
    await writeFile(join(projectRoot, 'created.txt'), 'created', 'utf-8')
    const completed = await manager.completeTurn(
      'project1',
      'thread1',
      before.id,
      projectRoot,
      'completed'
    )

    expect(completed.changes.map((change) => `${change.kind}:${change.path}`)).toEqual([
      'created:created.txt',
      'modified:existing.txt'
    ])
    expect((await manager.list('project1', 'thread1'))[0]?.id).toBe(before.id)
    await expect(
      manager.getFileDiff('project1', 'thread1', before.id, 'existing.txt')
    ).resolves.toMatchObject({
      path: 'existing.txt',
      kind: 'modified',
      binary: false,
      before: 'before',
      after: 'after',
      truncated: false
    })

    const failed = await manager.markFailed(
      'project1',
      'thread1',
      before.id,
      'Post-turn contract validation failed'
    )
    expect(failed).toMatchObject({
      status: 'failed',
      failure: 'Post-turn contract validation failed'
    })

    const rolledBack = await manager.rollback('project1', 'thread1', before.id)
    expect(rolledBack.status).toBe('rolled_back')
    await expect(readFile(join(projectRoot, 'created.txt'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await expect(readFile(join(projectRoot, 'existing.txt'), 'utf-8')).resolves.toBe('before')
  })

  it('drives the file changes card, review, and undo from the per-thread turn journal', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const projectId = `journal-project-${suffix}`
    const threadId = `journal-thread-${suffix}`
    temporaryPaths.push(join(getConfigRoot(), 'projects', projectId))
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'existing.txt'), 'before', 'utf-8')
    await writeFile(join(projectRoot, 'untouched.txt'), 'same', 'utf-8')

    const turn = await manager.beginTurn(
      projectId,
      threadId,
      projectRoot,
      'Journal turn',
      false,
      undefined,
      true
    )
    const before = await manager.captureToolPathStates(projectId, projectRoot, [
      'existing.txt',
      'created.txt',
      'untouched.txt'
    ])
    await writeFile(join(projectRoot, 'existing.txt'), 'after', 'utf-8')
    await writeFile(join(projectRoot, 'created.txt'), 'created', 'utf-8')
    await writeFile(join(projectRoot, 'foreign.txt'), 'not this tool', 'utf-8')

    const source = claimedSource('journal')
    const recorded = await manager.recordToolCallJournalChange({
      projectId,
      threadId,
      turnId: turn.id,
      projectPath: projectRoot,
      toolPartId: source.toolPartId,
      paths: ['existing.txt', 'created.txt', 'untouched.txt'],
      before,
      source
    })
    expect(recorded.sort()).toEqual(['created.txt', 'existing.txt'])

    const journal = JSON.parse(await readFile(threadTurnJournalPath(projectId, threadId), 'utf-8'))
    expect(journal.turns[turn.id]).toHaveLength(2)

    const completed = await manager.completeTurn(
      projectId,
      threadId,
      turn.id,
      projectRoot,
      'completed'
    )
    expect(completed.journalDriven).toBe(true)
    expect(completed.changes.map((change) => `${change.kind}:${change.path}`)).toEqual([
      'created:created.txt',
      'modified:existing.txt'
    ])
    const [summary] = await manager.listSummaries(projectId, threadId)
    expect(summary?.changes.every((change) => (change.sources?.length ?? 0) > 0)).toBe(true)
    await expect(
      manager.getFileDiff(projectId, threadId, turn.id, 'existing.txt')
    ).resolves.toMatchObject({ before: 'before', after: 'after' })

    await manager.rollback(projectId, threadId, turn.id)
    await expect(readFile(join(projectRoot, 'existing.txt'), 'utf-8')).resolves.toBe('before')
    await expect(readFile(join(projectRoot, 'created.txt'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await expect(readFile(join(projectRoot, 'foreign.txt'), 'utf-8')).resolves.toBe('not this tool')
  })

  it('falls back to the journal baseline when a tool event reads disk after the write', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const projectId = `journal-race-project-${suffix}`
    const threadId = `journal-race-thread-${suffix}`
    temporaryPaths.push(join(getConfigRoot(), 'projects', projectId))
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'page.svelte'), 'before', 'utf-8')
    const turn = await manager.beginTurn(
      projectId,
      threadId,
      projectRoot,
      'Race turn',
      false,
      undefined,
      true
    )
    await writeFile(join(projectRoot, 'page.svelte'), 'after', 'utf-8')
    // The harness emitted running + completed together after the write, so the
    // "before" capture already sees the new bytes.
    const racedBefore = await manager.captureToolPathStates(projectId, projectRoot, ['page.svelte'])
    const source = claimedSource('raced')
    await manager.recordToolCallJournalChange({
      projectId,
      threadId,
      turnId: turn.id,
      projectPath: projectRoot,
      toolPartId: source.toolPartId,
      paths: ['page.svelte'],
      before: racedBefore,
      source
    })
    const completed = await manager.completeTurn(
      projectId,
      threadId,
      turn.id,
      projectRoot,
      'completed'
    )
    expect(completed.changes.map((change) => `${change.kind}:${change.path}`)).toEqual([
      'modified:page.svelte'
    ])
    await expect(
      manager.getFileDiff(projectId, threadId, turn.id, 'page.svelte')
    ).resolves.toMatchObject({ before: 'before', after: 'after' })
  })

  it('journals a batch JSON script write that static shell parsing cannot see', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const projectId = `journal-batch-project-${suffix}`
    const threadId = `journal-batch-thread-${suffix}`
    temporaryPaths.push(join(getConfigRoot(), 'projects', projectId))
    const manager = await testCheckpointManager()
    const messages = join(projectRoot, 'packages', 'shared', 'src', 'i18n', 'messages')
    await mkdir(messages, { recursive: true })
    await writeFile(join(messages, 'en.json'), '{"editor_text":"Text"}\n', 'utf-8')
    await writeFile(join(messages, 'es.json'), '{"editor_text":"Texto"}\n', 'utf-8')

    const turn = await manager.beginTurn(
      projectId,
      threadId,
      projectRoot,
      'Batch JSON edit',
      false,
      undefined,
      true
    )
    const input = {
      command:
        'bun tools/i18n/add-messages.ts packages/shared/src/i18n/messages .cio/tmp/batch.json'
    }
    const running: Extract<AgentPart, { type: 'tool' }> = {
      type: 'tool',
      id: 'part-batch-json',
      messageID: 'message-batch-json',
      callID: 'call-batch-json',
      tool: 'bash',
      state: { status: 'running', input }
    }
    const completedPart: Extract<AgentPart, { type: 'tool' }> = {
      ...running,
      state: { status: 'completed', input }
    }
    const session = {
      sessionId: `session-batch-${suffix}`,
      projectId,
      threadId,
      projectPath: projectRoot,
      activeTurnId: turn.id,
      openUnboundedTools: new Set<string>(),
      pendingWindowScans: new Set<Promise<void>>(),
      pendingJournalWrites: new Set<Promise<void>>()
    } as unknown as SessionInfo
    const host = {
      checkpointManager: manager,
      units: {
        processes: {
          matchingUserTerminalWindows: () => []
        }
      },
      broadcast: () => undefined
    } as unknown as ChatEngine
    const tools = new ChatEngineUtilitiesTools(host)

    tools.trackUnboundedToolWindow(session, running)
    await session.unboundedWindowStart
    await writeFile(
      join(messages, 'en.json'),
      '{"editor_text":"Text","editor_save":"Save"}\n',
      'utf-8'
    )
    await writeFile(
      join(messages, 'es.json'),
      '{"editor_text":"Texto","editor_save":"Guardar"}\n',
      'utf-8'
    )
    tools.trackUnboundedToolWindow(session, completedPart)
    tools.trackToolCallJournal(session, completedPart)
    await Promise.all([...(session.pendingWindowScans ?? [])])
    await Promise.all([...(session.pendingJournalWrites ?? [])])

    const completed = await manager.completeTurn(
      projectId,
      threadId,
      turn.id,
      projectRoot,
      'completed'
    )
    expect(completed.changes.map((change) => `${change.kind}:${change.path}`)).toEqual([
      'modified:packages/shared/src/i18n/messages/en.json',
      'modified:packages/shared/src/i18n/messages/es.json'
    ])
    expect(
      completed.changeSourceRefs?.['packages/shared/src/i18n/messages/en.json']?.[0]
    ).toMatchObject({
      toolPartId: 'part-batch-json',
      verification: 'shell-window-and-content'
    })
  })

  it('shows an edit located past the diff window head instead of an empty diff', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    // Push the change far beyond the 64KB diff-window head.
    const padding = '0123456789\n'.repeat(7000)
    const original = `${padding}MARKER_BEFORE\n`
    const changed = `${padding}MARKER_AFTER\n`

    await writeFile(join(projectRoot, 'large.txt'), original, 'utf-8')
    const before = await manager.beginTurn(
      'project1',
      'thread1',
      projectRoot,
      'Large file edit',
      false
    )
    await writeFile(join(projectRoot, 'large.txt'), changed, 'utf-8')
    await manager.completeTurn('project1', 'thread1', before.id, projectRoot, 'completed')

    const diff = await manager.getFileDiff('project1', 'thread1', before.id, 'large.txt')
    expect(diff.truncated).toBe(true)
    expect(diff.before).toContain('MARKER_BEFORE')
    expect(diff.after).toContain('MARKER_AFTER')
    expect(diff.before).not.toBe(diff.after)
  })

  it('recovers changes from legacy completed checkpoints with empty change arrays', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    await writeFile(join(projectRoot, 'existing.txt'), 'before', 'utf-8')

    const checkpoint = await manager.beginTurn(
      'project1',
      'thread1',
      projectRoot,
      'Legacy checkpoint',
      false
    )
    await writeFile(join(projectRoot, 'existing.txt'), 'after', 'utf-8')
    await manager.completeTurn('project1', 'thread1', checkpoint.id, projectRoot, 'completed')

    const row = database.get<{ data: string }>(
      'SELECT json(data) AS data FROM turn_checkpoints WHERE turn_id = ?',
      checkpoint.id
    )
    if (!row) throw new Error('Expected persisted checkpoint row')
    const legacy = JSON.parse(row.data) as TurnCheckpoint
    legacy.changes = []
    delete legacy.changeFilterApplied
    database.run(
      'UPDATE turn_checkpoints SET data = ? WHERE turn_id = ?',
      JSON.stringify(legacy),
      checkpoint.id
    )

    const recovered = await manager.get('project1', 'thread1', checkpoint.id)
    expect(recovered?.changes.map((change) => `${change.kind}:${change.path}`)).toEqual([
      'modified:existing.txt'
    ])
    expect((await manager.list('project1', 'thread1'))[0]?.changes).toHaveLength(1)
    await expect(
      manager.getFileDiff('project1', 'thread1', checkpoint.id, 'existing.txt')
    ).resolves.toMatchObject({
      path: 'existing.txt',
      kind: 'modified',
      before: 'before',
      after: 'after'
    })
  })

  it('returns the head of a newly created file and marks it truncated when large', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    const content = 'a'.repeat(70_000)

    const before = await manager.beginTurn(
      'project1',
      'thread1',
      projectRoot,
      'Create large file',
      false
    )
    await writeFile(join(projectRoot, 'created-large.txt'), content, 'utf-8')
    await manager.completeTurn('project1', 'thread1', before.id, projectRoot, 'completed')

    const diff = await manager.getFileDiff('project1', 'thread1', before.id, 'created-large.txt')
    expect(diff).toMatchObject({ kind: 'created', binary: false, truncated: true })
    expect(diff.after).toBe('a'.repeat(64 * 1024))
    expect(diff.before).toBeUndefined()
  })

  // The app's own scratch folder is never the turn's work: a card that offers
  // `.cio/tmp/report.txt` beside the real files is noise the user has to clear
  // by hand, so write evidence for it is dropped like any excluded directory.
  it('never records the scratch folder as a change, even with write evidence', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'tracked.txt'), 'before', 'utf-8')
    const turn = await manager.beginTurn('project1', 'thread1', projectRoot, 'Scratch note', false)
    await writeFile(join(projectRoot, 'tracked.txt'), 'after', 'utf-8')
    const scratchPath = '.cio/work/feature/progress.md'
    await mkdir(join(projectRoot, '.cio/work/feature'), { recursive: true })
    await writeFile(join(projectRoot, scratchPath), '# Progress', 'utf-8')

    const completed = await manager.completeTurn(
      'project1',
      'thread1',
      turn.id,
      projectRoot,
      'completed',
      undefined,
      undefined,
      { changeSources: new Map([[scratchPath, [claimedSource(scratchPath)]]]) }
    )

    expect(completed.changes.map((change) => change.path)).toEqual(['tracked.txt'])
    expect(completed.changeSourceRefs?.[scratchPath]).toBeUndefined()
    expect(completed.toolSources && Object.keys(completed.toolSources)).toHaveLength(0)
  })

  it('reports a diff whose content blob is gone instead of failing the read', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'existing.txt'), 'before', 'utf-8')
    const turn = await manager.beginTurn('project1', 'thread1', projectRoot, 'Content gone', false)
    await writeFile(join(projectRoot, 'existing.txt'), 'after-missing-blob', 'utf-8')
    const completed = await manager.completeTurn(
      'project1',
      'thread1',
      turn.id,
      projectRoot,
      'completed'
    )
    const afterHash = completed.changes[0]?.after?.hash
    if (!afterHash) throw new Error('Expected the completed change to record an after hash')
    await rm(join(getConfigRoot(), 'projects', 'project1', 'blobs', afterHash), { force: true })

    await expect(
      manager.getFileDiff('project1', 'thread1', turn.id, 'existing.txt')
    ).resolves.toMatchObject({ kind: 'modified', binary: false, contentUnavailable: true })
  })

  it('marks an active turn as interrupted for restart recovery', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()

    const checkpoint = await manager.beginTurn(
      'project2',
      'thread2',
      projectRoot,
      'Interrupted',
      false
    )
    const interrupted = await manager.markActiveInterrupted('project2', 'thread2')

    expect(interrupted).toMatchObject({ id: checkpoint.id, status: 'interrupted' })
  })

  it('rebinds the active checkpoint source to a steer mid-turn', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()

    const checkpoint = await manager.beginTurn(
      'project4',
      'thread4',
      projectRoot,
      'Initial prompt',
      false,
      'msg_original'
    )
    expect(checkpoint.sourceMessageId).toBe('msg_original')

    // A steer arrives while the turn is still active.
    await manager.rebindActiveSource('project4', 'thread4', 'msg_steer')
    const rebound = await manager.get('project4', 'thread4', checkpoint.id)
    expect(rebound?.sourceMessageId).toBe('msg_steer')

    // Re-bind is a no-op once the turn is completed.
    await manager.completeTurn('project4', 'thread4', checkpoint.id, projectRoot, 'completed')
    await manager.rebindActiveSource('project4', 'thread4', 'msg_after')
    const completed = await manager.get('project4', 'thread4', checkpoint.id)
    expect(completed?.sourceMessageId).toBe('msg_steer')
  })

  it('diffs an in-flight turn against disk without persisting anything', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'tracked.txt'), 'before', 'utf-8')

    const checkpoint = await manager.beginTurn(
      'project5',
      'thread5',
      projectRoot,
      'Live turn',
      false
    )
    await writeFile(join(projectRoot, 'tracked.txt'), 'after', 'utf-8')
    await writeFile(join(projectRoot, 'new.txt'), 'created', 'utf-8')

    const modified = await manager.getLiveFileDiff(
      'project5',
      'thread5',
      checkpoint.id,
      'tracked.txt'
    )
    expect(modified).toMatchObject({
      path: 'tracked.txt',
      kind: 'modified',
      binary: false,
      before: 'before',
      after: 'after'
    })

    const created = await manager.getLiveFileDiff('project5', 'thread5', checkpoint.id, 'new.txt')
    expect(created).toMatchObject({ path: 'new.txt', kind: 'created', after: 'created' })

    // Paths outside the project root are rejected even mid-turn.
    await expect(
      manager.getLiveFileDiff('project5', 'thread5', checkpoint.id, '../outside.txt')
    ).rejects.toThrow('outside this checkpoint')

    // Completion freezes the checkpoint: live diffs stop resolving.
    await manager.completeTurn('project5', 'thread5', checkpoint.id, projectRoot, 'completed')
    await expect(
      manager.getLiveFileDiff('project5', 'thread5', checkpoint.id, 'tracked.txt')
    ).rejects.toThrow('no longer active')
  })

  it('finalizes an active turn as completed when the harness demonstrably finished', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'existing.txt'), 'before', 'utf-8')

    const checkpoint = await manager.beginTurn(
      'project2',
      'thread2',
      projectRoot,
      'Completed before stop',
      false
    )
    await writeFile(join(projectRoot, 'existing.txt'), 'after', 'utf-8')

    const completed = await manager.markActiveCompleted('project2', 'thread2')

    expect(completed).toMatchObject({ id: checkpoint.id, status: 'completed' })
    expect(completed?.failure).toBeUndefined()
    expect(completed?.changes.map((change) => change.path)).toContain('existing.txt')
  })

  it('restores only selected paths and rejects files changed after capture', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'first.txt'), 'before-first', 'utf-8')
    await writeFile(join(projectRoot, 'second.txt'), 'before-second', 'utf-8')

    const checkpoint = await manager.beginTurn(
      'project3',
      'thread3',
      projectRoot,
      'Selective restore',
      false
    )
    await writeFile(join(projectRoot, 'first.txt'), 'after-first', 'utf-8')
    await writeFile(join(projectRoot, 'second.txt'), 'after-second', 'utf-8')
    await manager.completeTurn('project3', 'thread3', checkpoint.id, projectRoot, 'completed')

    const partial = await manager.rollbackPaths('project3', 'thread3', checkpoint.id, ['first.txt'])
    expect(partial).toMatchObject({
      status: 'completed',
      rolledBackPaths: ['first.txt']
    })
    await expect(readFile(join(projectRoot, 'first.txt'), 'utf-8')).resolves.toBe('before-first')

    await writeFile(join(projectRoot, 'second.txt'), 'later-edit', 'utf-8')
    await expect(
      manager.rollbackPaths('project3', 'thread3', checkpoint.id, ['second.txt'])
    ).rejects.toThrow('changed after this checkpoint')
  })

  it('keeps sub-agent family changes on the parent card and drops foreign edits', async () => {
    const setup = async (): Promise<{
      manager: CheckpointManager
      database: Database
      projectRoot: string
      parent: TurnCheckpoint
    }> => {
      const projectRoot = await temporaryDirectory('codeinoven-project-')
      const database = await createTestDb()
      testDatabases.push(database)
      const manager = new CheckpointManager(database)
      await writeFile(join(projectRoot, 'mine.txt'), 'before', 'utf-8')
      await writeFile(join(projectRoot, 'worker.txt'), 'before', 'utf-8')
      await writeFile(join(projectRoot, 'unrelated.txt'), 'before', 'utf-8')

      const parent = await manager.beginTurn(
        'project1',
        'coordinator',
        projectRoot,
        'Parent turn',
        false
      )

      // A worker sub-agent thread of this coordinator completes a turn inside
      // the window. The sub-turn file diff can be empty when snapshots are
      // cached, so seed its recorded changes the way a real editing turn does.
      const workerTurn = await manager.beginTurn(
        'project1',
        'worker-a',
        projectRoot,
        'Worker turn',
        false
      )
      await writeFile(join(projectRoot, 'worker.txt'), 'worker-edit', 'utf-8')
      const workerDone = await manager.completeTurn(
        'project1',
        'worker-a',
        workerTurn.id,
        projectRoot,
        'completed'
      )
      database.run(
        'UPDATE turn_checkpoints SET data = ? WHERE turn_id = ?',
        JSON.stringify({
          ...workerDone,
          changes: [{ path: 'worker.txt', kind: 'modified', binary: false }],
          changeSourceRefs: { 'worker.txt': [claimedSource('worker.txt')] }
        }),
        workerDone.id
      )

      // An unrelated concurrent thread also completes a turn inside the window.
      const otherTurn = await manager.beginTurn(
        'project1',
        'stranger',
        projectRoot,
        'Other turn',
        false
      )
      await writeFile(join(projectRoot, 'unrelated.txt'), 'other-thread', 'utf-8')
      const otherDone = await manager.completeTurn(
        'project1',
        'stranger',
        otherTurn.id,
        projectRoot,
        'completed'
      )
      database.run(
        'UPDATE turn_checkpoints SET data = ? WHERE turn_id = ?',
        JSON.stringify({
          ...otherDone,
          changes: [{ path: 'unrelated.txt', kind: 'modified', binary: false }],
          changeSourceRefs: { 'unrelated.txt': [claimedSource('unrelated.txt')] }
        }),
        otherDone.id
      )

      // The parent edits its own file too.
      await writeFile(join(projectRoot, 'mine.txt'), 'parent-edit', 'utf-8')
      return { manager, database, projectRoot, parent }
    }

    // With family knowledge, the worker sub-agent's edit stays on the parent
    // card while the truly foreign thread's path drops.
    const family = await setup()
    const familyDone = await family.manager.completeTurn(
      'project1',
      'coordinator',
      family.parent.id,
      family.projectRoot,
      'completed',
      undefined,
      new Set(['mine.txt', 'worker.txt', 'unrelated.txt']),
      {
        precisePaths: new Set(['mine.txt']),
        ownThreadIds: new Set(['coordinator', 'worker-a'])
      }
    )
    expect(familyDone.changes.map((change) => change.path)).toEqual(['mine.txt', 'worker.txt'])

    // Without family knowledge, the same snapshot hides the worker sub-agent's
    // work entirely   the regression this test locks in.
    const plain = await setup()
    const plainDone = await plain.manager.completeTurn(
      'project1',
      'coordinator',
      plain.parent.id,
      plain.projectRoot,
      'completed'
    )
    expect(plainDone.changes.map((change) => change.path)).toEqual(['mine.txt'])
  })

  // Regression: two long turns overlap in one project. The older turn claimed a
  // file long before this turn started and then rewrote it again inside this
  // window (a formatter run), so the only claim this turn could see was older
  // than its own start. It was discarded, and the write was credited to a
  // read-only answer card that never touched the file.
  it('treats a live claim older than the turn start as foreign while it runs', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'mine.txt'), 'before', 'utf-8')
    await writeFile(join(projectRoot, 'theirs.txt'), 'before', 'utf-8')

    const turn = await manager.beginTurn('project1', 'reader', projectRoot, 'Reader turn', false)
    await writeFile(join(projectRoot, 'mine.txt'), 'my edit', 'utf-8')
    await writeFile(join(projectRoot, 'theirs.txt'), 'rewritten by the other turn', 'utf-8')

    const completed = await manager.completeTurn(
      'project1',
      'reader',
      turn.id,
      projectRoot,
      'completed',
      undefined,
      undefined,
      {
        precisePaths: new Set(['mine.txt']),
        foreignPrecisePaths: new Map([['theirs.txt', turn.before.createdAt - 60_000]])
      }
    )

    expect(completed.changes.map((change) => change.path)).toEqual(['mine.txt'])
  })

  // Regression: a checkpoint's change list is a project-wide diff, so a turn that
  // finished first also lists files a still-running turn was editing. Treating
  // that list as a claim revoked the real owner's work when it finished second,
  // and its card came up empty with every path marked foreign.
  it('does not revoke a path a completed turn only swept into its diff', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    await writeFile(join(projectRoot, 'borrowed.txt'), 'before', 'utf-8')
    await writeFile(join(projectRoot, 'claimed.txt'), 'before', 'utf-8')

    // The reading turn is already running when the other turn finishes inside
    // its window, which is the only order the foreign scan can act on.
    const mine = await manager.beginTurn('project1', 'reader', projectRoot, 'Reading turn', false)
    const borrowed = await manager.beginTurn('project1', 'other', projectRoot, 'Other turn', false)
    await writeFile(join(projectRoot, 'borrowed.txt'), 'written by the reading turn', 'utf-8')
    await writeFile(join(projectRoot, 'claimed.txt'), 'written by the other turn', 'utf-8')
    const borrowedDone = await manager.completeTurn(
      'project1',
      'other',
      borrowed.id,
      projectRoot,
      'completed'
    )
    database.run(
      'UPDATE turn_checkpoints SET data = ? WHERE turn_id = ?',
      JSON.stringify({
        ...borrowedDone,
        changes: [
          { path: 'borrowed.txt', kind: 'modified', binary: false },
          { path: 'claimed.txt', kind: 'modified', binary: false }
        ],
        // The other turn only ever wrote claimed.txt; borrowed.txt was in its
        // diff because this turn was writing it at the same time.
        changeSourceRefs: { 'claimed.txt': [claimedSource('claimed.txt')] }
      }),
      borrowedDone.id
    )

    await writeFile(join(projectRoot, 'borrowed.txt'), 'my own fix', 'utf-8')
    const completed = await manager.completeTurn(
      'project1',
      'reader',
      mine.id,
      projectRoot,
      'completed',
      undefined,
      undefined,
      // This turn wrote borrowed.txt through a shell window, which is how a
      // harness that edits from an inline script records its own evidence.
      { changeSources: new Map([['borrowed.txt', [claimedSource('borrowed.txt')]]]) }
    )

    expect(completed.changes.map((change) => change.path)).toEqual(['borrowed.txt'])
  })

  // The other half of the same rule: a borrowed path this turn cannot prove it
  // wrote must stay off its card, or the card lists a third turn's files.
  it('keeps a borrowed path off a turn that cannot show it wrote the file', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    await writeFile(join(projectRoot, 'theirs.txt'), 'before', 'utf-8')

    const mine = await manager.beginTurn('project1', 'reader', projectRoot, 'Reading turn', false)
    const other = await manager.beginTurn('project1', 'other', projectRoot, 'Other turn', false)
    await writeFile(join(projectRoot, 'theirs.txt'), 'third turn mid-write', 'utf-8')
    const otherDone = await manager.completeTurn(
      'project1',
      'other',
      other.id,
      projectRoot,
      'completed'
    )
    database.run(
      'UPDATE turn_checkpoints SET data = ? WHERE turn_id = ?',
      JSON.stringify({
        ...otherDone,
        changes: [{ path: 'theirs.txt', kind: 'modified', binary: false }],
        changeSourceRefs: { 'theirs.txt': [] }
      }),
      otherDone.id
    )

    const completed = await manager.completeTurn(
      'project1',
      'reader',
      mine.id,
      projectRoot,
      'completed'
    )

    expect(completed.changes).toEqual([])
  })

  // A foreign shell window only proves the file moved while another turn's
  // command ran, which is exactly what happens when this turn writes the file.
  // It must not outrank this turn's own recorded write evidence.
  it("keeps a path this turn wrote over another turn's shell window", async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'mine.txt'), 'before', 'utf-8')

    const turn = await manager.beginTurn('project1', 'writer', projectRoot, 'Writer turn', false)
    await writeFile(join(projectRoot, 'mine.txt'), 'my fix', 'utf-8')
    const completed = await manager.completeTurn(
      'project1',
      'writer',
      turn.id,
      projectRoot,
      'completed',
      undefined,
      undefined,
      {
        changeSources: new Map([['mine.txt', [claimedSource('mine.txt')]]]),
        foreignWindowPaths: new Map([['mine.txt', turn.before.createdAt + 1]])
      }
    )

    expect(completed.changes.map((change) => change.path)).toEqual(['mine.txt'])
  })

  // Another thread's turn in flight makes the project-wide diff unusable: its
  // writes look exactly like this turn's, so a turn that only answered a
  // question reported a room full of files another thread was writing.
  it('claims only its own evidence while another turn is in flight', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'mine.txt'), 'before', 'utf-8')
    await writeFile(join(projectRoot, 'theirs.txt'), 'before', 'utf-8')

    const turn = await manager.beginTurn('project1', 'reader', projectRoot, 'Reader turn', false)
    await writeFile(join(projectRoot, 'mine.txt'), 'my fix', 'utf-8')
    await writeFile(join(projectRoot, 'theirs.txt'), 'another turn mid-write', 'utf-8')
    const completed = await manager.completeTurn(
      'project1',
      'reader',
      turn.id,
      projectRoot,
      'completed',
      undefined,
      undefined,
      {
        changeSources: new Map([['mine.txt', [claimedSource('mine.txt')]]]),
        contestedDiff: true
      }
    )

    expect(completed.changes.map((change) => change.path)).toEqual(['mine.txt'])
  })

  // Regression: a shell window records any path that moved while its command
  // ran, and it used to store that as a source entry with no source at all.
  // Completion's rescue step read the bare key as this turn's own write
  // evidence, so a read-only turn in a contested project claimed the whole room
  // of files the other running thread was writing.
  it('does not claim a file only a bare shell window saw move while a turn runs', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'theirs.txt'), 'before', 'utf-8')

    const turn = await manager.beginTurn('project1', 'reader', projectRoot, 'Reader turn', false)
    await writeFile(join(projectRoot, 'theirs.txt'), 'another turn mid-write', 'utf-8')
    const completed = await manager.completeTurn(
      'project1',
      'reader',
      turn.id,
      projectRoot,
      'completed',
      undefined,
      undefined,
      {
        changeSources: new Map([['theirs.txt', []]]),
        contestedDiff: true
      }
    )

    expect(completed.changes).toEqual([])
    expect(completed.changeFilterApplied).toBe(true)
  })

  // The other half: alone in the project, a file a shell command wrote belongs
  // on the turn's card even when no tool names it as a target.
  it('keeps a file a shell window measured on an uncontested turn', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    await writeFile(join(projectRoot, 'generated.txt'), 'before', 'utf-8')

    const turn = await manager.beginTurn('project1', 'writer', projectRoot, 'Writer turn', false)
    await writeFile(join(projectRoot, 'generated.txt'), 'written by a script', 'utf-8')
    const completed = await manager.completeTurn(
      'project1',
      'writer',
      turn.id,
      projectRoot,
      'completed',
      undefined,
      undefined,
      { changeSources: new Map([['generated.txt', []]]) }
    )

    expect(completed.changes.map((change) => change.path)).toEqual(['generated.txt'])
  })

  // Regression: the harness published no live part events at all, and the
  // finish-time transcript re-read came back without tool calls, so the source
  // map was empty. The mirrored transcript still held the turn's own edit; the
  // card reported nothing because the contested diff could not be claimed.
  it('claims a path the durable transcript proves when the live map is empty', async () => {
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    database.run(
      `INSERT OR IGNORE INTO projects(id, name, path, source, provider_id, workflow_id, thread_limit, change_tracking_mode, created_at, updated_at)
       VALUES('project1', 'Project', '/project1', 'local', 'pi', 'default', 70, 'manual', 1, 1)`
    )
    database.run(
      `INSERT INTO threads(id, project_id, provider_id, title, status, pinned, archived, read, scope_bucket_id, created_at, updated_at, last_activity)
       VALUES('reader', 'project1', '', 'Reader', 'created', 0, 0, 1, 'default', 1, 1, 1)`
    )
    await writeFile(join(projectRoot, 'mine.txt'), 'before', 'utf-8')
    await writeFile(join(projectRoot, 'theirs.txt'), 'before', 'utf-8')

    const turn = await manager.beginTurn('project1', 'reader', projectRoot, 'Reader turn', false)
    await writeFile(join(projectRoot, 'mine.txt'), 'my edit', 'utf-8')
    await writeFile(join(projectRoot, 'theirs.txt'), 'another turn mid-write', 'utf-8')
    // The mirror the app wrote: one settlement-only assistant message holding a
    // completed edit plus the read-only tool that must never claim a file.
    database.run(
      `INSERT INTO agent_messages(id, thread_id, role, parts, created_at)
       VALUES('msg-1', 'reader', 'assistant', ?, ?)`,
      [
        JSON.stringify([
          {
            type: 'tool',
            id: 'msg-1:tool:call-1',
            messageID: 'msg-1',
            callID: 'call-1',
            tool: 'edit',
            state: { status: 'completed', input: { path: join(projectRoot, 'mine.txt') } }
          },
          {
            type: 'tool',
            id: 'msg-1:tool:call-2',
            messageID: 'msg-1',
            callID: 'call-2',
            tool: 'read',
            state: { status: 'completed', input: { path: join(projectRoot, 'theirs.txt') } }
          }
        ]),
        turn.before.createdAt
      ]
    )

    const evidence = await manager.transcriptWriteEvidence('project1', 'reader', projectRoot)
    expect([...evidence.keys()]).toEqual(['mine.txt'])

    const completed = await manager.completeTurn(
      'project1',
      'reader',
      turn.id,
      projectRoot,
      'completed',
      undefined,
      undefined,
      { changeSources: evidence, contestedDiff: true }
    )

    expect(completed.changes.map((change) => change.path)).toEqual(['mine.txt'])
    expect(completed.changeSourceRefs?.['mine.txt']?.length).toBe(1)
    expect(completed.toolSources?.['msg-1:tool:call-1']?.tool).toBe('edit')
  })

  it('bounds the failure text written to a checkpoint', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const manager = await testCheckpointManager()
    const before = await manager.beginTurn('project1', 'thread1', projectRoot, 'Failed turn', false)
    const transcript = 'Fixed, validated, and committed. '.repeat(200)
    const failed = await manager.markFailed('project1', 'thread1', before.id, transcript)
    const failure = failed.failure
    if (failure === undefined) throw new Error('markFailed did not record failure text')
    expect(failure.length).toBeLessThanOrEqual(MAX_CHECKPOINT_FAILURE_LENGTH + 1)
    expect(failure.endsWith('…')).toBe(true)
  })

  it('settles a checkpoint no process can finalize, without inventing a diff', async () => {
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    await writeFile(join(projectRoot, 'file.txt'), 'before', 'utf-8')
    const active = await manager.beginTurn('projectY', 'threadY', projectRoot, 'Abandoned', false)
    // No process owns the turn any more: nothing can walk to this row, and the
    // renderer would treat it as in flight forever.
    database.run('DELETE FROM active_turns WHERE project_id = ? AND thread_id = ?', [
      'projectY',
      'threadY'
    ])

    const settled = await manager.settleAbandonedActiveCheckpoints({ minAgeMs: 0 })

    expect(settled).toBe(1)
    const stored = await manager.get('projectY', 'threadY', active.id)
    expect(stored?.status).toBe('interrupted')
    expect(stored?.stopReason).toBe('crash')
    expect(stored?.changes).toEqual([])
    expect(stored?.after).toBeUndefined()
    // The window stays at the turn's own start, so a settled row can never
    // claim an assistant message's file card.
    expect(stored?.completedAt).toBe(active.createdAt)
    expect(stored?.failure).toContain('No process was left to finish this turn')
  })

  it('leaves a checkpoint alone while a recorded owner may still be alive', async () => {
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const active = await manager.beginTurn('projectZ', 'threadZ', projectRoot, 'In flight', false)
    database.run('UPDATE active_turns SET owner_pid = ? WHERE project_id = ? AND thread_id = ?', [
      424_242,
      'projectZ',
      'threadZ'
    ])

    const kept = await manager.settleAbandonedActiveCheckpoints({
      minAgeMs: 0,
      isOwnerAlive: () => true
    })
    expect(kept).toBe(0)
    expect((await manager.get('projectZ', 'threadZ', active.id))?.status).toBe('active')

    const settled = await manager.settleAbandonedActiveCheckpoints({
      minAgeMs: 0,
      isOwnerAlive: () => false
    })
    expect(settled).toBe(1)
    expect((await manager.get('projectZ', 'threadZ', active.id))?.status).toBe('interrupted')
  })

  // Regression: a long-lived harness shell sits wherever its last `cd` left it,
  // while write evidence is parsed from commands that start at the project root.
  // A contested diff then kept only evidence paths, and none of them matched the
  // real change paths, so a turn that committed three files recorded none.
  it('lines up a write target parsed from a deeper shell directory', async () => {
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    const journal = join('apps', 'application', 'src', 'journal')
    const viewer = join(journal, 'viewer')
    await mkdir(join(projectRoot, viewer), { recursive: true })
    await writeFile(join(projectRoot, viewer, 'carousel.ts'), 'before', 'utf-8')
    await writeFile(join(projectRoot, journal, 'foreign.ts'), 'untouched', 'utf-8')

    const turn = await manager.beginTurn(
      'project-shelldir',
      'thread-shelldir',
      projectRoot,
      'Drawer turn',
      false
    )
    await writeFile(join(projectRoot, viewer, 'carousel.ts'), 'after', 'utf-8')
    // Another thread is writing here at the same time, which is what makes the
    // diff claimable only through this turn's own evidence.
    await writeFile(join(projectRoot, journal, 'foreign.ts'), 'their edit', 'utf-8')
    const completed = await manager.completeTurn(
      'project-shelldir',
      'thread-shelldir',
      turn.id,
      projectRoot,
      'completed',
      undefined,
      undefined,
      {
        contestedDiff: true,
        changeSources: new Map([['viewer/carousel.ts', [claimedSource('viewer/carousel.ts')]]])
      }
    )

    expect(completed.changes.map((change) => change.path)).toEqual([
      'apps/application/src/journal/viewer/carousel.ts'
    ])
    expect(
      completed.changeSourceRefs?.['apps/application/src/journal/viewer/carousel.ts']
    ).toHaveLength(1)
  })

  // A turn's tool calls are routinely mirrored after its checkpoint settled, so
  // the card listed every file without provenance and its head read `Detected`.
  // The transcript read later proves the edits, and the pass records them.
  it('fills in the tool sources a card read from a detected diff', async () => {
    // Canonical, because the snapshot records the resolved root while the tool
    // input carries the path the agent typed.
    const projectRoot = await realpath(await temporaryDirectory('codeinoven-project-'))
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    const source = join(projectRoot, 'src', 'proven.ts')
    const generated = join(projectRoot, 'src', 'generated.ts')
    await mkdir(join(projectRoot, 'src'), { recursive: true })
    await writeFile(source, 'before', 'utf-8')
    await writeFile(generated, 'before', 'utf-8')

    database.run(
      `INSERT OR IGNORE INTO projects(id, name, path, source, provider_id, workflow_id, thread_limit, change_tracking_mode, created_at, updated_at)
       VALUES('project-proven', 'Project', ?, 'local', 'pi', 'default', 70, 'manual', 1, 1)`,
      [projectRoot]
    )
    database.run(
      `INSERT INTO threads(id, project_id, provider_id, title, status, pinned, archived, read, scope_bucket_id, created_at, updated_at, last_activity)
       VALUES('thread-proven', 'project-proven', '', 'Proven', 'created', 0, 0, 1, 'default', 1, 1, 1)`
    )
    const turn = await manager.beginTurn(
      'project-proven',
      'thread-proven',
      projectRoot,
      'Turn',
      false
    )
    await writeFile(source, 'edited', 'utf-8')
    await writeFile(generated, 'rewritten by a generator', 'utf-8')
    const completed = await manager.completeTurn(
      'project-proven',
      'thread-proven',
      turn.id,
      projectRoot,
      'completed'
    )
    expect(completed.changes).toHaveLength(2)
    expect(completed.changeSourceRefs).toBeUndefined()

    database.run(
      `INSERT INTO agent_messages(id, thread_id, role, parts, created_at)
       VALUES('msg-proven', 'thread-proven', 'assistant', ?, ?)`,
      [
        JSON.stringify([
          {
            type: 'tool',
            id: 'msg-proven:tool:call-1',
            messageID: 'msg-proven',
            callID: 'call-1',
            tool: 'edit',
            state: { status: 'completed', input: { path: source } }
          }
        ]),
        turn.before.createdAt
      ]
    )

    expect(await manager.backfillChangeProvenance()).toBe(1)
    const backfilled = await manager.get('project-proven', 'thread-proven', turn.id)
    expect(backfilled?.changes).toHaveLength(2)
    expect(Object.keys(backfilled?.changeSourceRefs ?? {})).toEqual(['src/proven.ts'])
    expect(backfilled?.toolSources?.['msg-proven:tool:call-1']?.tool).toBe('edit')
    expect(backfilled?.provenanceCheckedAt).toBeGreaterThan(0)

    // The card that still lists an unproven file is not rescanned every launch.
    expect(await manager.backfillChangeProvenance()).toBe(0)
  })

  // Reading a candidate costs a parse of the row's whole file map, and the
  // predicate cannot be answered from an index, so the pass has to bound its own
  // scan: an old finished turn is never worth re-reading, and on a long-lived
  // install scanning all of them held the one database connection for seconds at
  // launch and again every half hour.
  it('does not re-read a card older than the provenance window', async () => {
    const projectRoot = await realpath(await temporaryDirectory('codeinoven-project-'))
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    const source = join(projectRoot, 'src', 'aged.ts')
    await mkdir(join(projectRoot, 'src'), { recursive: true })
    await writeFile(source, 'before', 'utf-8')
    database.run(
      `INSERT OR IGNORE INTO projects(id, name, path, source, provider_id, workflow_id, thread_limit, change_tracking_mode, created_at, updated_at)
       VALUES('project-aged', 'Project', ?, 'local', 'pi', 'default', 70, 'manual', 1, 1)`,
      [projectRoot]
    )
    database.run(
      `INSERT INTO threads(id, project_id, provider_id, title, status, pinned, archived, read, scope_bucket_id, created_at, updated_at, last_activity)
       VALUES('thread-aged', 'project-aged', '', 'Aged', 'created', 0, 0, 1, 'default', 1, 1, 1)`
    )
    const turn = await manager.beginTurn('project-aged', 'thread-aged', projectRoot, 'Turn', false)
    await writeFile(source, 'edited', 'utf-8')
    database.run(
      `INSERT INTO agent_messages(id, thread_id, role, parts, created_at)
       VALUES('msg-aged', 'thread-aged', 'assistant', ?, ?)`,
      [
        JSON.stringify([
          {
            type: 'tool',
            id: 'msg-aged:tool:call-1',
            messageID: 'msg-aged',
            callID: 'call-1',
            tool: 'edit',
            state: { status: 'completed', input: { path: source } }
          }
        ]),
        turn.before.createdAt
      ]
    )
    const completed = await manager.completeTurn(
      'project-aged',
      'thread-aged',
      turn.id,
      projectRoot,
      'completed'
    )
    expect(completed.changeSourceRefs).toBeUndefined()

    // Far outside the window: the row would be a candidate on every other field,
    // and it must not be read at all.
    database.run(`UPDATE turn_checkpoints SET created_at = ? WHERE turn_id = ?`, [
      Date.now() - 60 * 24 * 60 * 60 * 1000,
      turn.id
    ])
    expect(await manager.backfillChangeProvenance()).toBe(0)
    const untouched = await manager.get('project-aged', 'thread-aged', turn.id)
    expect(untouched?.changeSourceRefs).toBeUndefined()

    // The same row inside the window is read and filled in.
    database.run(`UPDATE turn_checkpoints SET created_at = ? WHERE turn_id = ?`, [
      Date.now(),
      turn.id
    ])
    expect(await manager.backfillChangeProvenance()).toBe(1)
    const filled = await manager.get('project-aged', 'thread-aged', turn.id)
    expect(Object.keys(filled?.changeSourceRefs ?? {})).toEqual(['src/aged.ts'])
  })

  it('repairs an empty card from the scope worktree its snapshots were taken in', async () => {
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    // A scoped thread works in its own managed worktree while the project row
    // still points at the main checkout. Evidence has to resolve against the
    // snapshot root, or every write in the worktree resolves to nothing.
    // Canonical, because a snapshot records the resolved root while a command
    // carries the path the agent typed.
    const worktree = await realpath(await temporaryDirectory('codeinoven-scope-'))
    database.run(
      `INSERT OR IGNORE INTO projects(id, name, path, source, provider_id, workflow_id, thread_limit, change_tracking_mode, created_at, updated_at)
       VALUES('project-scope', 'Project', '/main-checkout', 'local', 'pi', 'default', 70, 'manual', 1, 1)`
    )
    database.run(
      `INSERT INTO threads(id, project_id, provider_id, title, status, pinned, archived, read, scope_bucket_id, created_at, updated_at, last_activity)
       VALUES('scope-thread', 'project-scope', '', 'Scope', 'created', 0, 0, 1, 'scope-a', 1, 1, 1)`
    )
    const journal = join(worktree, 'apps', 'application', 'src', 'journal')
    await mkdir(journal, { recursive: true })
    const target = join(journal, 'viewer.css')
    await writeFile(target, 'before', 'utf-8')

    const turn = await manager.beginTurn(
      'project-scope',
      'scope-thread',
      worktree,
      'Drawer turn',
      false
    )
    await writeFile(target, 'after', 'utf-8')
    database.run(
      `INSERT INTO agent_messages(id, thread_id, role, parts, created_at)
       VALUES('msg-scope', 'scope-thread', 'assistant', ?, ?)`,
      [
        JSON.stringify([
          {
            type: 'tool',
            id: 'msg-scope:tool:call-1',
            messageID: 'msg-scope',
            callID: 'call-1',
            tool: 'bash',
            state: {
              status: 'completed',
              input: {
                command: `cd ${journal} && python3 - <<'PY'
p='viewer.css'
s=open(p).read()
open(p,'w').write(s)
PY`
              }
            }
          }
        ]),
        turn.before.createdAt
      ]
    )

    // Contested, with no live evidence: completion records nothing and keeps
    // both snapshot maps for exactly this repair.
    const completed = await manager.completeTurn(
      'project-scope',
      'scope-thread',
      turn.id,
      worktree,
      'completed',
      undefined,
      undefined,
      { contestedDiff: true }
    )
    expect(completed.changes).toEqual([])

    expect(await manager.repairEvidenceDroppedCheckpoints()).toBe(1)
    const repaired = await manager.get('project-scope', 'scope-thread', turn.id)
    expect(repaired?.changes.map((change) => change.path)).toEqual([
      'apps/application/src/journal/viewer.css'
    ])
    expect(repaired?.changeSourceRefs?.['apps/application/src/journal/viewer.css']?.length).toBe(1)
  })

  it('strips overlong legacy failure text when reading a checkpoint', async () => {
    const database = await createTestDb()
    testDatabases.push(database)
    const manager = new CheckpointManager(database)
    const projectRoot = await temporaryDirectory('codeinoven-project-')
    const before = await manager.beginTurn(
      'projectX',
      'threadX',
      projectRoot,
      'Poisoned turn',
      false
    )
    await manager.completeTurn('projectX', 'threadX', before.id, projectRoot, 'completed')
    // Simulate a legacy poisoned row saved before the failure bound existed.
    const poisoned: TurnCheckpoint = {
      ...(await manager.get('projectX', 'threadX', before.id))!,
      failure: 'Fixed, validated, and committed. ## What went wrong '.repeat(80)
    }
    database.run(
      'INSERT OR REPLACE INTO turn_checkpoints(turn_id, project_id, thread_id, data, created_at) VALUES(?, ?, ?, ?, ?)',
      [
        poisoned.id,
        poisoned.projectId,
        poisoned.threadId,
        JSON.stringify(poisoned),
        poisoned.createdAt
      ]
    )
    const listed = (await manager.list('projectX', 'threadX')).find(
      (checkpoint) => checkpoint.id === before.id
    )
    expect(listed?.failure).toBeUndefined()
    expect((await manager.get('projectX', 'threadX', before.id))?.failure).toBeUndefined()
  })
})
