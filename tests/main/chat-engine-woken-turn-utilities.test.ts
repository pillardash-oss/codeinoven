/**
 * A turn the harness starts on its own still has app utilities.
 *
 * Opencode resumes a session by itself when the background command that made the
 * model end its turn reports back, and the completion notification is written
 * into the session as a new execution. Nothing is prompted, so the turn never
 * runs prepareTurnUtilities, and the gateway this session's `cio_*` tools point
 * at was torn down (`cleanupTurn` deletes the turn's token) with the turn that
 * ended. Every utility call in that woken turn then answered "Not found", and the
 * agent spent the rest of its work believing the capability layer was gone: one
 * thread finished 18 store screenshots and could not render or cite a single one.
 *
 * These lock in the engine's answer   the same re-arm a steer that lands after a
 * cleanup uses   and that nothing else about a live turn re-arms it.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: vi.fn((): unknown[] => []) },
  app: { isPackaged: false, getPath: () => tmpdir() },
  ipcMain: { handle: () => undefined },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8')
  }
}))

import { createTestDb, destroyTestDb } from './database/test-helper'
import { removeTempRoot } from '../helpers/temp-root'
import type { Database } from '../../src/main/database/database'
import { ProjectRepo } from '../../src/main/database/repositories/project-repo'
import { StorageEngine } from '../../src/main/storage/storage-engine'
import { ChatEngine } from '../../src/main/chat/chat-engine'
import type { AgentEvent, ThreadSettings } from '../../src/lib/types'
import type { HarnessDriver } from '../../src/main/drivers/driver.interface'

const PROJECT_ID = 'project-wake'
const PROJECT_PATH = '/work/woken'
const SESSION_ID = 'ses_woken'
const THREAD_TITLE = 'Woken turn'

const settings: ThreadSettings = {
  harnessId: 'opencode',
  providerId: 'opencode',
  modelId: 'big-pickle',
  thinkingLevel: 'minimal',
  permissionLevel: 'auto_review'
}

const temporaryDatabases: Database[] = []
const originalConfigRoot = process.env['CODEINOVEN_CONFIG_ROOT']
let temporaryConfigRoot = ''

beforeEach(() => {
  temporaryConfigRoot = mkdtempSync(join(tmpdir(), 'codeinoven-woken-utilities-'))
  process.env['CODEINOVEN_CONFIG_ROOT'] = temporaryConfigRoot
})

afterEach(async () => {
  temporaryDatabases.splice(0).forEach(destroyTestDb)
  await removeTempRoot(temporaryConfigRoot)
  temporaryConfigRoot = ''
  if (originalConfigRoot === undefined) delete process.env['CODEINOVEN_CONFIG_ROOT']
  else process.env['CODEINOVEN_CONFIG_ROOT'] = originalConfigRoot
})

/** A driver that only has to be resolved: the re-arm itself is stubbed. */
function stubDriver(): HarnessDriver {
  return { id: 'opencode', name: 'OpenCode' } as unknown as HarnessDriver
}

interface Fixture {
  engine: ChatEngine
  threadId: string
  driver: HarnessDriver
  /** The gateway rebuild this turn caused, as the utilities unit was asked for it. */
  rearm: ReturnType<typeof vi.fn>
}

async function fixture(): Promise<Fixture> {
  const db = await createTestDb()
  temporaryDatabases.push(db)
  new ProjectRepo(db).upsert({
    id: PROJECT_ID,
    name: 'Woken turn',
    path: PROJECT_PATH,
    source: 'local',
    providerId: settings.providerId,
    workflowId: 'default',
    threadLimit: 10,
    changeTrackingMode: 'manual',
    createdAt: Date.now(),
    updatedAt: Date.now()
  })
  const engine = new ChatEngine(new StorageEngine(temporaryConfigRoot), db)
  const thread = await engine.threadManager.createThread({
    projectId: PROJECT_ID,
    providerId: settings.providerId,
    title: THREAD_TITLE,
    settings
  })
  const driver = stubDriver()
  engine.drivers.set('opencode', driver as never)
  engine.registerSession(SESSION_ID, PROJECT_ID, thread.id, PROJECT_PATH, 'auto_review', 'opencode')
  // The session had settled: its turn ended, and with it the gateway was torn down.
  engine.sessionStatuses.set(SESSION_ID, { state: 'idle' })
  const rearm = vi
    .spyOn(engine.units['utilities'], 'rearmSteerUtilities')
    .mockResolvedValue(undefined)
  vi.spyOn(engine, 'driverForAccount').mockResolvedValue(driver)
  return { engine, threadId: thread.id, driver, rearm }
}

/** The event opencode's own resume maps to: an execution it started, not the app. */
function wokenEvent(): AgentEvent {
  return { type: 'session.status', sessionId: SESSION_ID, status: { state: 'working' } }
}

/** A fire-and-forget rebuild has async hops before it reaches the spy. */
async function settled(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

describe('a turn the harness started on its own', () => {
  it('re-arms the utility gateway the ended turn tore down', async () => {
    const { engine, threadId, driver, rearm } = await fixture()

    engine.handleDriverEvent('opencode', wokenEvent(), driver)
    await settled()

    expect(rearm).toHaveBeenCalledTimes(1)
    expect(rearm).toHaveBeenCalledWith(
      driver,
      PROJECT_ID,
      threadId,
      SESSION_ID,
      PROJECT_PATH,
      settings
    )
  })

  it('leaves a live turn alone: a repeated working status is not a new one', async () => {
    const { engine, driver, rearm } = await fixture()
    engine.sessionStatuses.set(SESSION_ID, { state: 'working' })

    engine.handleDriverEvent('opencode', wokenEvent(), driver)
    await settled()

    expect(rearm).not.toHaveBeenCalled()
  })

  it('re-arms only once for a session that has already been woken', async () => {
    const { engine, driver, rearm } = await fixture()

    engine.handleDriverEvent('opencode', wokenEvent(), driver)
    await settled()
    // Every later status of the same woken execution says nothing new.
    engine.handleDriverEvent('opencode', wokenEvent(), driver)
    await settled()

    expect(rearm).toHaveBeenCalledTimes(1)
  })

  it('keeps a failed rebuild from escaping into the event stream', async () => {
    const { engine, driver, rearm } = await fixture()
    rearm.mockRejectedValueOnce(new Error('the utility registry is unavailable'))

    engine.handleDriverEvent('opencode', wokenEvent(), driver)
    await settled()

    expect(rearm).toHaveBeenCalledTimes(1)
  })
})
