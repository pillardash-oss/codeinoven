/**
 * Real-binary end-to-end coverage for a background job waking a thread.
 *
 * Opencode promises the model that a background command "resumes you
 * automatically when the command finishes", then resumes the session itself and
 * writes the completion notification into it as a new execution. This suite
 * proves the whole chain through the app's own parts   ChatEngine, the real
 * OpenCodeV2Driver, a real `opencode serve`, a real background shell, and a real
 * model   because none of that can be proven by unit tests:
 *
 *   1. a turn ends while a background command is still running;
 *   2. the driver does not lose that job's server, so the harness can still
 *      deliver its completion;
 *   3. the harness starts a new execution by itself;
 *   4. the engine opens a turn it never prompted, so the thread goes back to
 *      working, and the completion lands in the thread's messages.
 *
 * Gated on `OPENCODE_E2E_BINARY` (absolute path to `opencode`) like the rest of
 * the real-binary suites, and it needs a model that can call the shell tool:
 *
 *   OPENCODE_E2E_BINARY=/opt/homebrew/bin/opencode \
 *   OPENCODE_E2E_MODEL=opencode/big-pickle \
 *   bunx vitest run tests/main/chat-engine-background-wake.e2e.test.ts
 */
import { execFileSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentMessage, ThreadSettings } from '../../src/lib/types'

vi.mock('electron', () => ({
  BrowserWindow: class {
    static getAllWindows(): unknown[] {
      return []
    }
  },
  app: { isPackaged: false, getPath: () => process.cwd() },
  ipcMain: { handle: () => undefined },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8')
  },
  powerMonitor: { on: () => undefined, removeListener: () => undefined }
}))

import { createTestDb, destroyTestDb } from './database/test-helper'
import { ProjectRepo } from '../../src/main/database/repositories/project-repo'
import { StorageEngine } from '../../src/main/storage/storage-engine'
import { ChatEngine } from '../../src/main/chat/chat-engine'
import {
  resolvedOpenCodeCommand,
  warmOpenCodeInstallation
} from '../../src/main/agents/opencode-installation'
import { OpenCodeV2Driver } from '../../src/main/drivers/opencode-v2-driver'
import { discoverOpenCodeV2Catalog } from '../../src/main/opencode-v2/opencode-v2-discovery'
import type { Database } from '../../src/main/database/database'

const binary = process.env['OPENCODE_E2E_BINARY']
const modelRef = process.env['OPENCODE_E2E_MODEL'] ?? 'opencode/big-pickle'
const maybe = binary ? describe : describe.skip

/** Scratch lives under the project's gitignored `.cio/tmp`, never the OS temp dir. */
const SANDBOX = resolve(process.cwd(), '.cio/tmp/opencode-wake-e2e')
const HOME_DIR = join(SANDBOX, 'home')
const PROJECT_DIR = join(SANDBOX, 'project')

const sandboxEnv: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: HOME_DIR,
  XDG_CONFIG_HOME: join(HOME_DIR, '.config'),
  XDG_DATA_HOME: join(HOME_DIR, '.local', 'share'),
  XDG_STATE_HOME: join(HOME_DIR, '.local', 'state'),
  XDG_CACHE_HOME: join(HOME_DIR, '.cache')
}

const PROJECT_ID = 'wake-project'
const MARKER = 'WAKE-E2E-DONE'

const settings: ThreadSettings = {
  harnessId: 'opencode',
  providerId: modelRef.split('/')[0] ?? 'opencode',
  modelId: modelRef.split('/').slice(1).join('/'),
  thinkingLevel: 'minimal',
  permissionLevel: 'full_access'
}

interface DriverAccess {
  drivers: Map<string, unknown>
}

const databases: Database[] = []
const originalConfigRoot = process.env['CODEINOVEN_CONFIG_ROOT']
const CONFIG_ROOT = join(SANDBOX, 'config')
/** The sandbox's own OpenCode data directory: its job ledger is the evidence. */
const OPENCODE_DB = join(HOME_DIR, '.local', 'share', 'opencode', 'opencode.db')

/** Read the sandbox job ledger, which records every background command. */
function readJobs(): string[] {
  try {
    const output = execFileSync('sqlite3', [OPENCODE_DB, 'select kind, status from job'], {
      encoding: 'utf8'
    })
    return output.trim().split('\n').filter(Boolean)
  } catch (error) {
    // No ledger yet (no background command has ever run) or no sqlite3 CLI.
    return [`job ledger unavailable: ${String(error)}`]
  }
}

let engine: ChatEngine | null = null
let driver: OpenCodeV2Driver | null = null

/** Poll until `probe` answers true, or fail naming what never happened. */
async function waitFor(
  what: string,
  probe: () => Promise<boolean>,
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return true
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`)
}

maybe('a background command wakes its thread', () => {
  beforeAll(async () => {
    await rm(SANDBOX, { recursive: true, force: true })
    await mkdir(join(HOME_DIR, '.config', 'opencode'), { recursive: true })
    await mkdir(PROJECT_DIR, { recursive: true })
    await writeFile(
      join(HOME_DIR, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: modelRef }, null, 2),
      'utf8'
    )
    process.env['CODEINOVEN_CONFIG_ROOT'] = CONFIG_ROOT
    // Boot one server against the sandbox data directory before anything runs in
    // parallel: OpenCode migrates its own SQLite schema on first boot, and the
    // engine starts several servers at once (catalog, title, the turn), which
    // races that one-time migration.
    const warm = await warmOpenCodeInstallation().catch(() => null)
    const command = warm ? resolvedOpenCodeCommand() : (binary ?? 'opencode')
    const warmed = await discoverOpenCodeV2Catalog({
      command,
      cwd: PROJECT_DIR,
      env: sandboxEnv
    }).catch(() => null)
    if (!warmed?.ok) throw new Error('the sandbox OpenCode V2 server never became ready')

    const db = await createTestDb()
    databases.push(db)
    new ProjectRepo(db).upsert({
      id: PROJECT_ID,
      name: 'Wake probe',
      path: PROJECT_DIR,
      source: 'local',
      providerId: settings.providerId,
      workflowId: 'default',
      threadLimit: 10,
      changeTrackingMode: 'manual',
      createdAt: Date.now(),
      updatedAt: Date.now()
    })
    engine = new ChatEngine(new StorageEngine(CONFIG_ROOT), db)
    driver = new OpenCodeV2Driver(undefined, undefined, sandboxEnv, command)
    // Same wiring the engine applies to its own drivers: without this the
    // injected driver's events never reach the engine and the thread would sit
    // on the optimistic `executing` a dispatch writes.
    ;(engine as unknown as DriverAccess).drivers.set('opencode', driver)
    driver.setProcessObserver?.(engine.state.agentProcesses)
    driver.onEvent((event) => engine?.handleDriverEvent('opencode', event, driver ?? undefined))
  })

  afterAll(async () => {
    driver?.dispose()
    await engine?.dispose().catch(() => undefined)
    databases.splice(0).forEach(destroyTestDb)
    await rm(SANDBOX, { recursive: true, force: true })
    if (originalConfigRoot === undefined) delete process.env['CODEINOVEN_CONFIG_ROOT']
    else process.env['CODEINOVEN_CONFIG_ROOT'] = originalConfigRoot
  })

  it('ends a turn on a running background command, then starts a turn by itself', async () => {
    if (!engine || !driver) throw new Error('engine not wired')
    const threads = engine.threadManager
    const thread = await threads.createThread({
      projectId: PROJECT_ID,
      providerId: settings.providerId,
      title: 'Background wake',
      settings
    })

    // What the window is told, recorded as the engine emits it: the running
    // spinner and the live trace are fed only by these.
    const broadcasts: Array<{ type: string; detail: string }> = []
    const liveEngine = engine
    const originalBroadcast = liveEngine.broadcast.bind(liveEngine)
    const broadcastSpy = vi
      .spyOn(liveEngine, 'broadcast')
      .mockImplementation((event: Parameters<typeof liveEngine.broadcast>[0]) => {
        const detail =
          event.type === 'session.status'
            ? `${event.status.state}${'issue' in event.status ? `:${event.status.issue.message}` : ''}`
            : event.type === 'message.part.updated'
              ? `${event.part.type}:${event.part.type === 'text' ? event.part.text.slice(0, 40) : ''}`
              : ''
        broadcasts.push({ type: event.type, detail })
        originalBroadcast(event)
      })

    const startedAt = Date.now()
    const at = (): string => `+${Math.round((Date.now() - startedAt) / 100) / 10}s`
    /** Thread status trail: `status@+1.2s`, one entry per change. */
    const statuses: string[] = []
    const track = async (): Promise<void> => {
      const row = await threads.getThread(PROJECT_ID, thread.id)
      const status = row?.status ?? 'missing'
      if (statuses.at(-1)?.split('@')[0] !== status) statuses.push(`${status}@${at()}`)
    }
    const completions = (): number => statuses.filter((s) => s.startsWith('completed')).length
    /** True when the thread parked instead of running, which a spent quota does. */
    const providerRefused = (): boolean =>
      statuses.some((entry) => entry.startsWith('working-paused') || entry.startsWith('failed'))

    const instruction =
      'Use the shell tool with the `background: true` argument to run exactly: ' +
      `\`sleep 8; echo ${MARKER}\`. ` +
      'Never run it in the foreground and never wait for it. After starting it, ' +
      'end your turn immediately with one short sentence.'

    // A model may run the command in the foreground instead of backgrounding it,
    // which is a bad turn rather than a failing feature, so the attempt is
    // retried: the assertion is about what the app does once a job exists.
    let woke = false
    let backgrounded = false
    let backgroundRows: Awaited<ReturnType<typeof engine.listProcesses>> = []
    /** The update gate's view while the command ran, read inside the attempt. */
    let gateWorkingSessions = 0
    let gateThreads: Array<{ projectId: string; threadId: string }> = []
    for (let attempt = 1; attempt <= 3 && !woke; attempt += 1) {
      const completionsBefore = completions()
      const text =
        attempt === 1
          ? instruction
          : `${instruction} This is mandatory: the previous attempt ran it in the ` +
            'foreground, so pass `background: true` this time.'
      await engine.sendPrompt(PROJECT_ID, thread.id, settings, text, [])

      const ended = await waitFor(
        `turn ${attempt} to end`,
        async () => {
          await track()
          return completions() > completionsBefore || providerRefused()
        },
        180_000
      ).catch(() => false)
      await track()
      if (providerRefused()) {
        // A refusal before the turn runs is the model's own answer (quota, an
        // unknown id, a rejected credential), not this suite's subject.
        const row = await threads.getThread(PROJECT_ID, thread.id)
        const refusal = broadcasts
          .filter((entry) => entry.type === 'session.status' && !entry.detail.startsWith('working'))
          .map((entry) => entry.detail)
          .join(' | ')
        throw new Error(
          `the harness refused the turn before it ran (${statuses.join(' → ')}): ` +
            `${(row?.lastError ?? refusal) || 'no error recorded'} - ` +
            'rerun later or set OPENCODE_E2E_MODEL'
        )
      }
      if (!ended) {
        // eslint-disable-next-line no-console
        console.log(`attempt ${attempt}: turn did not end`, statuses.join(' → '))
        break
      }

      backgrounded = readJobs().some((job) => job.includes('running'))
      // The window's process list is where the thread chip and the Processes
      // panel read from: a running background command has to be in it.
      // Read the update gate here, while the command is still running and the
      // thread's turn is already over: that window is the whole point.
      gateWorkingSessions = engine.workingSessionCount()
      gateThreads = engine.threadsWithBackgroundWork()
      const running = await engine.listProcesses(PROJECT_ID, thread.id)
      backgroundRows = running.filter((process) => process.role === 'background-command')
      // eslint-disable-next-line no-console
      console.log(
        `attempt ${attempt}: process rows ${JSON.stringify(
          running.map((process) => `${process.role ?? 'harness'}:${process.pid}`)
        )}`
      )
      // eslint-disable-next-line no-console
      console.log(
        `attempt ${attempt}: statuses ${statuses.join(' → ')}, jobs ` +
          `${readJobs().join(' | ') || 'none'}`
      )
      if (!backgrounded) continue

      // Nothing prompts the thread again: the harness resumes the session once
      // the command finishes, and the engine opens a turn for that resume.
      woke = await waitFor(
        'the thread to wake by itself',
        async () => {
          await track()
          return completions() === 1 && statuses.slice(-1)[0]?.startsWith('executing') === true
        },
        180_000
      ).catch(() => false)
      await track()
      // eslint-disable-next-line no-console
      console.log(`attempt ${attempt}: after the wake ${statuses.join(' → ')}`)
    }

    // eslint-disable-next-line no-console
    console.log('final statuses:', statuses.join(' → '))
    expect(backgrounded).toBe(true)
    // The app knew the command was running before it ever finished, which is
    // what the thread row's terminal mark and the Processes row are drawn from.
    expect(backgroundRows.length).toBeGreaterThan(0)
    expect(backgroundRows[0]?.command.length ?? 0).toBeGreaterThan(0)
    // And it counted as work for the update gate, so an unattended install could
    // not restart the app out from under it: the thread's turn had already ended.
    // eslint-disable-next-line no-console
    console.log(
      `update gate while the command ran: ${gateWorkingSessions} working, ` +
        `${gateThreads.length} thread(s) with background work`
    )
    expect(gateWorkingSessions).toBeGreaterThan(0)
    expect(gateThreads).toContainEqual({ projectId: PROJECT_ID, threadId: thread.id })
    // Nothing is left claiming work once the command finished.
    expect(engine.threadsWithBackgroundWork()).toEqual([])
    expect(statuses.some((entry) => entry.startsWith('executing'))).toBe(true)
    expect(woke).toBe(true)

    // The wake's turn finishes on its own.
    await waitFor(
      'the wake turn to finish',
      async () => {
        await track()
        return completions() >= 2
      },
      180_000
    ).catch(() => false)
    await track()
    // eslint-disable-next-line no-console
    console.log('final statuses:', statuses.join(' → '))
    expect(completions()).toBeGreaterThanOrEqual(2)

    // The window is told the session is working again, and it is handed the
    // wake's own content, so the trace streams it instead of appearing on the
    // next reopen.
    const workingBroadcasts = broadcasts.filter(
      (entry) => entry.type === 'session.status' && entry.detail === 'working'
    )
    const textBroadcasts = broadcasts.filter(
      (entry) => entry.type === 'message.part.updated' && entry.detail.startsWith('text:')
    )
    // eslint-disable-next-line no-console
    console.log(
      `broadcasts: ${broadcasts.length} total, ${workingBroadcasts.length} working status, ` +
        `${textBroadcasts.length} text parts`
    )
    expect(workingBroadcasts.length).toBeGreaterThan(0)
    expect(textBroadcasts.some((entry) => entry.detail.toLowerCase().includes('background'))).toBe(
      true
    )
    broadcastSpy.mockRestore()

    const messages: AgentMessage[] = await engine.loadMessages(PROJECT_ID, thread.id)
    const assistantText = messages
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => message.parts)
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('\n')
      .trim()
    // eslint-disable-next-line no-console
    console.log('assistant text:', JSON.stringify(assistantText.slice(-400)))

    // The model answered with what the command printed, which can only happen
    // when the harness's own completion notification reached it: nothing prompts
    // this thread after the first turn.
    expect(assistantText).toContain(MARKER)
    // Nothing is left pinning the session: the job settled when it woke the
    // thread, so its completed call was never mistaken for a new job.
    expect(readJobs()).toEqual([])
    // And it leaves the list once it finished, so nothing claims it still runs.
    const afterWake = await engine.listProcesses(PROJECT_ID, thread.id)
    expect(afterWake.filter((process) => process.role === 'background-command')).toEqual([])
  }, 900_000)
})
