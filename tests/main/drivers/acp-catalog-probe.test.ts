/**
 * A catalog probe is a probe, not a conversation.
 *
 * The model picker asks every installed harness for its models. An ACP agent can
 * only answer through a live process, so the probe spawns one — and that spawn
 * used to be permanent and per project: four projects meant four kiro/kilo/cursor
 * runtimes idling for hours, invisible to the task manager because nothing ever
 * registered them as a harness root.
 *
 * These tests hold the driver to three rules a native harness already follows:
 * the probe runs in one app-owned directory whatever project asked, the process
 * is registered with the process observer, and the process is gone once the
 * answer is in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

vi.mock('electron', () => ({
  BrowserWindow: class {
    getAllWindows(): unknown[] {
      return []
    }
  },
  app: { isPackaged: false, getPath: () => tmpdir() },
  ipcMain: { handle: () => undefined }
}))

import { StorageEngine } from '../../../src/main/storage/storage-engine'
import { AcpDriver } from '../../../src/main/drivers/acp-driver'
import { acpAgentStore } from '../../../src/main/drivers/acp/acp-agents-store'
import type { AcpAgent } from '../../../src/lib/acp'

/**
 * A minimal ACP peer: it answers the three requests a catalog probe makes and
 * records where it was started and how many times, so a test can see the spawn
 * the driver no longer leaves behind.
 */
const FIXTURE_AGENT = `
const { appendFileSync } = require('node:fs')
const spawnLog = process.env.ACP_PROBE_SPAWN_LOG
appendFileSync(spawnLog, process.cwd() + '\\n')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const answer = (message) => {
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    return
  }
  if (message.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        sessionId: 'probe-session',
        models: { availableModels: [{ modelId: 'fixture-model', name: 'Fixture Model' }] }
      }
    })
    return
  }
  send({ jsonrpc: '2.0', id: message.id, result: {} })
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  const lines = buffer.split('\\n')
  buffer = lines.pop() ?? ''
  for (const line of lines) {
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method !== undefined && message.id !== undefined) answer(message)
  }
})
`

const PROJECT_PATH = join(tmpdir(), 'acp-probe-project')
const observed: Array<{
  sessionId: string | undefined
  pid: number | undefined
  command: string
  cwd: string
}> = []
const pids: number[] = []

let root = ''
let agent: AcpAgent
let spawnLog = ''
let driver: AcpDriver

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'codeinoven-acp-probe-'))
  spawnLog = join(root, 'spawns.log')
  writeFileSync(spawnLog, '')
  const fixture = join(root, 'fixture-agent.cjs')
  writeFileSync(fixture, FIXTURE_AGENT)
  observed.length = 0
  pids.length = 0

  const storage = new StorageEngine(root)
  agent = await acpAgentStore(storage).save({
    name: 'Fixture Agent',
    command: process.execPath,
    args: [fixture],
    env: { ACP_PROBE_SPAWN_LOG: spawnLog }
  })
  driver = new AcpDriver(storage, agent)
  driver.setProcessObserver({
    watchProcess: (sessionId, pid, command, cwd) => {
      observed.push({ sessionId, pid, command, cwd })
      if (typeof pid === 'number') pids.push(pid)
    }
  })
})

afterEach(async () => {
  driver.dispose()
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone, which is the point of the test that got here.
    }
  }
  await delay(50)
  rmSync(root, { recursive: true, force: true })
})

describe('ACP catalog probing', () => {
  it('probes once in an app-owned directory, not in the asking project', async () => {
    const catalogs = await driver.listProviders(PROJECT_PATH)
    expect(catalogs[0]?.models.map((model) => model.id)).toEqual(['fixture-model'])

    // A child process reports the path it actually resolved, so a macOS temp
    // root needs its symlinked form back (`/tmp` is `/private/tmp` there), while
    // the observer receives the directory the driver handed to `spawn`.
    const probePath = join(root, 'eph-cwd', 'acp-catalog', agent.id)
    // One spawn, whatever project asked, and it ran where the app keeps scratch:
    // the catalog describes the agent, so keying it by project path spawned a
    // whole agent runtime per project to answer the same list.
    expect(readFileSync(spawnLog, 'utf8')).toBe(`${realpathSync(probePath)}\n`)
    expect(observed).toHaveLength(1)
    expect(observed[0]?.cwd).toBe(probePath)
    // App-wide root: no thread owns the agent, and the task manager lists it
    // under the app node the way the shared OpenCode server is listed.
    expect(observed[0]?.sessionId).toBeUndefined()
    expect(observed[0]?.command).toContain('fixture-agent.cjs')
  })

  it('stops the agent process once the catalog is read', async () => {
    await driver.listProviders(PROJECT_PATH)
    const pid = observed[0]?.pid
    expect(typeof pid).toBe('number')
    await expect(waitForExit(pid as number)).resolves.toBe(true)
  })

  it('shares one probe between concurrent callers', async () => {
    await Promise.all([
      driver.listProviders(PROJECT_PATH),
      driver.listProviders(join(tmpdir(), 'another-project')),
      driver.listProviders(PROJECT_PATH)
    ])
    expect(readFileSync(spawnLog, 'utf8').trim().split('\n')).toHaveLength(1)
  })
})

/** Resolve true once the pid no longer exists, or false when it is still there. */
async function waitForExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await delay(25)
  }
  return !isAlive(pid)
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
