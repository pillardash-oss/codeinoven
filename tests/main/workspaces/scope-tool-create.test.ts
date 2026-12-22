import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { simpleGit } from 'simple-git'
import { createTestDb, destroyTestDb } from '../database/test-helper'
import type { Database } from '../../../src/main/database/database'
import { ProjectRepo } from '../../../src/main/database/repositories/project-repo'
import { ProjectManager } from '../../../src/lib/engines/project-manager'
import { ScopeManager } from '../../../src/lib/engines/scope-manager'
import { ScopeWorktreeService } from '../../../src/main/git/scope-worktree-service'
import type { ScopeThreadLifecycle } from '../../../src/main/git/scope-worktree-service'
import { ScopeToolService } from '../../../src/main/workspaces/scope-tool-service'
import type {
  ScopeToolContext,
  ScopeToolGit
} from '../../../src/main/workspaces/scope-tool-service'
import { getScopeRootPath } from '../../../src/lib/utils'
import { removeTempRoot } from '../../helpers/temp-root'

const temporaryDatabases: Database[] = []
const temporaryPaths: string[] = []
const originalConfigRoot = process.env['CODEINOVEN_CONFIG_ROOT']
const originalSmokeFlag = process.env['CODEINOVEN_PACKAGED_SMOKE_OUTPUT']
let configRoot = ''
let repoPath = ''

beforeEach(() => {
  configRoot = mkdtempSync(join(tmpdir(), 'codeinoven-scope-tool-config-'))
  temporaryPaths.push(configRoot)
  process.env['CODEINOVEN_CONFIG_ROOT'] = configRoot
  process.env['CODEINOVEN_PACKAGED_SMOKE_OUTPUT'] = '1'
})

afterEach(async () => {
  temporaryDatabases.splice(0).forEach(destroyTestDb)
  await removeTempRoot(configRoot)
  for (const path of temporaryPaths.splice(0)) await removeTempRoot(path)
  configRoot = ''
  if (originalConfigRoot === undefined) delete process.env['CODEINOVEN_CONFIG_ROOT']
  else process.env['CODEINOVEN_CONFIG_ROOT'] = originalConfigRoot
  if (originalSmokeFlag === undefined) delete process.env['CODEINOVEN_PACKAGED_SMOKE_OUTPUT']
  else process.env['CODEINOVEN_PACKAGED_SMOKE_OUTPUT'] = originalSmokeFlag
})

async function createRepo(): Promise<string> {
  const repo = mkdtempSync(join(tmpdir(), 'codeinoven-scope-tool-repo-'))
  temporaryPaths.push(repo)
  const git = simpleGit(repo)
  await git.init(['-b', 'main'])
  await git.addConfig('user.email', 'test@example.com')
  await git.addConfig('user.name', 'Test')
  writeFileSync(join(repo, 'README.md'), '# repo\n')
  await git.add('.')
  await git.commit('initial')
  return repo
}

/**
 * The scope tool never handles Git itself: every write goes through the worktree
 * service and the scope manager. A create reaches no `getStatus` at all, so this
 * stub refuses instead of pretending to answer.
 */
const unusedGit: ScopeToolGit = {
  getStatus: async () => {
    throw new Error('The scope create test never reads Git status')
  },
  syncWith: async () => {
    throw new Error('The scope create test never syncs')
  },
  push: async () => {
    throw new Error('The scope create test never pushes')
  }
}

const context: ScopeToolContext = {
  projectId: 'p1',
  scopeBucketId: 'default',
  threadId: 'thread1',
  threadTitle: 'Triage PR #334',
  permissionLevel: 'auto_review'
}

interface Fixture {
  service: ScopeToolService
  scopes: ScopeManager
  threads: ScopeThreadLifecycle
  /** Every `moveThreadIntoScope` call, as the initiator it named. */
  moves: string[]
}

async function setup(options: { failMove?: boolean } = {}): Promise<Fixture> {
  const db = await createTestDb()
  temporaryDatabases.push(db)
  repoPath = await createRepo()
  new ProjectRepo(db).upsert({
    id: 'p1',
    name: 'Project',
    path: repoPath,
    source: 'local',
    providerId: 'openai',
    workflowId: 'default',
    threadLimit: 10,
    changeTrackingMode: 'manual',
    createdAt: Date.now(),
    updatedAt: Date.now()
  })
  const projects = new ProjectManager(db)
  const scopes = new ScopeManager(db)
  const worktrees = new ScopeWorktreeService(scopes, projects)
  const moves: string[] = []
  const threads: ScopeThreadLifecycle = {
    countThreadsInScope: async () => 0,
    deleteThreadsInScope: async () => 0,
    moveThreadsOutOfScope: async () => ({ moved: 0, evicted: 0 }),
    moveThreadIntoScope: async (_projectId, _threadId, _bucketId, initiator) => {
      moves.push(initiator)
      if (options.failMove) throw new Error('the thread could not be moved')
    }
  }
  const service = new ScopeToolService(worktrees, scopes, projects, unusedGit, {
    scopeThreads: threads
  })
  return { service, scopes, threads, moves }
}

describe.skipIf(process.platform === 'win32')('ScopeToolService create', () => {
  it('moves the calling thread into the new scope as an agent, and says which root wins', async () => {
    const f = await setup()

    const result = (await f.service.execute(
      { action: 'create', title: 'Triage PR 334', baseBranch: 'main', runSetup: false },
      context
    )) as { created: boolean; threadMoved: boolean; path: string; guidance: string }

    expect(result.created).toBe(true)
    expect(result.threadMoved).toBe(true)
    // The scope tool is the one caller the busy-thread rule lets through, so the
    // move names itself instead of being refused mid-turn.
    expect(f.moves).toEqual(['agent'])
    expect(result.guidance).toContain(result.path)
    expect(result.guidance).toContain('later turn starts in')
  }, 60_000)

  it('takes back the checkout, the branch and the scope when the create fails afterwards', async () => {
    const f = await setup({ failMove: true })

    await expect(
      f.service.execute(
        { action: 'create', title: 'Triage PR 334', baseBranch: 'main', runSetup: false },
        context
      )
    ).rejects.toThrow(/could not be moved/)

    // No worktree-backed scope is left behind for a retry to fork a second one
    // beside: the bucket is gone from the board,
    const board = await f.scopes.getBoard('p1')
    expect(board.buckets.map((bucket) => bucket.name)).not.toContain('Triage PR 334')
    // the checkout is gone from disk,
    expect(existsSync(getScopeRootPath('p1', 'triage-pr-334'))).toBe(false)
    // and the branch it created is gone from the repository.
    const branches = await simpleGit(repoPath).branch()
    expect(branches.all).not.toContain('cio/triage-pr-334')
  }, 60_000)
})
