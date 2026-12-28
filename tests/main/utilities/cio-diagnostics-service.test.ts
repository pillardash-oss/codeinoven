import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createTestDb, destroyTestDb } from '../database/test-helper'
import { ProjectRepo } from '../../../src/main/database/repositories/project-repo'
import { ThreadRepo } from '../../../src/main/database/repositories/thread-repo'
import { AgentMessageRepo } from '../../../src/main/database/repositories/agent-message-repo'
import type { Database } from '../../../src/main/database/database'
import { CioDiagnosticsService } from '../../../src/main/utilities/cio-diagnostics-service'
import { ThreadCheckpointRepo } from '../../../src/main/database/repositories/thread-checkpoint-repo'
import { MAIN_LOG_FILE, logDayName } from '../../../src/main/system/log-paths'
import { APP_SLUG, ORG_SLUG } from '../../../src/lib/brand'

const temporaryPaths: string[] = []
const temporaryDatabases: Database[] = []
const originalHome = process.env.HOME
let configRoot = ''

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'codeinoven-cio-diagnostics-'))
  temporaryPaths.push(home)
  process.env.HOME = home
  configRoot = join(home, '.config', ORG_SLUG, APP_SLUG)
  mkdirSync(join(configRoot, 'logs'), { recursive: true })
})

afterEach(() => {
  process.env.HOME = originalHome
  for (const path of temporaryPaths.splice(0)) rmSync(path, { force: true, recursive: true })
  temporaryDatabases.splice(0).forEach(destroyTestDb)
})

async function createServiceWithDb(): Promise<{
  service: CioDiagnosticsService
  db: Database
}> {
  const db = await createTestDb()
  temporaryDatabases.push(db)
  new ProjectRepo(db).upsert({
    id: 'project1',
    name: 'Test project',
    path: '/tmp/project1',
    source: 'local',
    providerId: 'openai',
    workflowId: 'default',
    threadLimit: 70,
    changeTrackingMode: 'manual',
    createdAt: Date.now(),
    updatedAt: Date.now()
  })
  const threadRepo = new ThreadRepo(db)
  threadRepo.upsert({
    id: 'thread-1',
    projectId: 'project1',
    providerId: 'openai',
    title: 'Broken checkout button',
    titleSource: 'auto',
    status: 'created',
    pinned: false,
    archived: false,
    read: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastActivity: Date.now(),
    workingDirectory: '/tmp/project1'
  })
  const messageRepo = new AgentMessageRepo(db)
  await messageRepo.upsert(
    {
      id: 'msg-1',
      role: 'user',
      parts: [{ type: 'text', id: 'p1', messageID: 'msg-1', text: 'Checkout is broken' }],
      createdAt: 1_000
    },
    'thread-1'
  )
  await messageRepo.upsert(
    {
      id: 'msg-2',
      role: 'assistant',
      parts: [
        {
          type: 'text',
          id: 'p2',
          messageID: 'msg-2',
          text: 'The crash came from src/checkout.ts with token=sk-abc123def456'
        }
      ],
      error: 'Provider request failed with Authorization Bearer abc.def.ghi',
      modelId: 'gpt-test',
      providerId: 'openai',
      createdAt: 2_000
    },
    'thread-1'
  )
  const names = new Map([['project1', 'Test project']])
  return { service: new CioDiagnosticsService(db, async () => names), db }
}

async function createService(): Promise<CioDiagnosticsService> {
  return (await createServiceWithDb()).service
}

/** Create a throwaway table with `count` rows so row-cap behaviour is real. */
async function createProbeTable(count: number): Promise<CioDiagnosticsService> {
  const { service, db } = await createServiceWithDb()
  db.run('CREATE TABLE probe (n INTEGER, label TEXT)')
  db.run(
    `INSERT INTO probe (n, label)
     WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${count})
     SELECT n, CASE WHEN n = 1 THEN 'api_key=supersecret123' ELSE 'row-' || n END FROM seq`
  )
  return service
}

describe('CioDiagnosticsService', () => {
  it('finds a thread by id and by exact title', async () => {
    const service = await createService()
    const byId = await service.lookupThread('thread-1')
    expect(byId.matchedThread).toMatchObject({ id: 'thread-1', projectName: 'Test project' })
    expect(byId.candidates).toEqual([])

    const byTitle = await service.lookupThread('Broken Checkout Button')
    expect(byTitle.matchedThread).toMatchObject({ id: 'thread-1' })

    const miss = await service.lookupThread('nonexistent')
    expect(miss.matchedThread).toBeNull()
    expect(miss.candidates).toEqual([])
  })

  it('searches threads by title substring across projects', async () => {
    const service = await createService()
    const found = await service.searchThreads('checkout')
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ id: 'thread-1', projectName: 'Test project' })
  })

  it('loads bounded redacted messages oldest-to-newest', async () => {
    const service = await createService()
    const page = await service.loadThreadMessages('thread-1', 10)
    expect(page.threadId).toBe('thread-1')
    expect(page.title).toBe('Broken checkout button')
    expect(page.messages).toHaveLength(2)
    expect(page.messages[0]).toMatchObject({ role: 'user', text: 'Checkout is broken' })
    expect(page.messages[1]?.role).toBe('assistant')
    // Secrets in message bodies and errors are redacted.
    expect(page.messages[1]?.text).not.toContain('sk-abc123def456')
    expect(page.messages[1]?.text).toContain('[REDACTED]')
    expect(page.messages[1]?.error).not.toContain('abc.def.ghi')
    expect(page.messages[1]?.error).toContain('[REDACTED]')
  })

  it('returns no messages for an unknown thread', async () => {
    const service = await createService()
    expect(await service.loadThreadMessages('missing-thread', 10)).toEqual({
      threadId: 'missing-thread',
      title: '',
      messages: [],
      hasOlder: false
    })
  })

  it('pages a long thread back to its beginning by message id', async () => {
    const { service, db } = await createServiceWithDb()
    const messageRepo = new AgentMessageRepo(db)
    for (let index = 3; index <= 8; index += 1) {
      await messageRepo.upsert(
        {
          id: `msg-${index}`,
          role: 'user',
          parts: [
            { type: 'text', id: `p${index}`, messageID: `msg-${index}`, text: `Request ${index}` }
          ],
          createdAt: index * 1_000
        },
        'thread-1'
      )
    }
    const newest = await service.loadThreadMessages('thread-1', 2)
    expect(newest.messages.map((message) => message.id)).toEqual(['msg-7', 'msg-8'])
    expect(newest.hasOlder).toBe(true)
    expect(newest.nextBeforeId).toBe('msg-7')
    expect(newest.note).toContain('before_id')

    const middle = await service.loadThreadMessages('thread-1', 2, newest.nextBeforeId)
    expect(middle.messages.map((message) => message.id)).toEqual(['msg-5', 'msg-6'])
    expect(middle.nextBeforeId).toBe('msg-5')

    const oldest = await service.loadThreadMessages('thread-1', 2, middle.nextBeforeId)
    expect(oldest.messages.map((message) => message.id)).toEqual(['msg-3', 'msg-4'])
    expect(oldest.hasOlder).toBe(true)

    const start = await service.loadThreadMessages('thread-1', 10, 'msg-3')
    expect(start.messages.map((message) => message.id)).toEqual(['msg-1', 'msg-2'])
    expect(start.hasOlder).toBe(false)
    expect(start.nextBeforeId).toBeUndefined()
  })

  it('refuses a before_id that is not in the thread instead of silently restarting', async () => {
    const service = await createService()
    await expect(service.loadThreadMessages('thread-1', 2, 'msg-unknown')).rejects.toThrow(
      /No message msg-unknown in thread thread-1/u
    )
  })

  it('reports what a turn did, with bounded and redacted tool evidence', async () => {
    const { service, db } = await createServiceWithDb()
    await new AgentMessageRepo(db).upsert(
      {
        id: 'msg-3',
        role: 'assistant',
        parts: [
          { type: 'text', id: 'p3', messageID: 'msg-3', text: 'Fixed the crash.' },
          {
            type: 'tool',
            id: 'p4',
            messageID: 'msg-3',
            callID: 'call-1',
            tool: 'bash',
            state: {
              status: 'completed',
              input: { command: 'bun test' },
              output: 'ok 12 tests',
              time: { start: 1, end: 2 }
            }
          },
          {
            type: 'tool',
            id: 'p5',
            messageID: 'msg-3',
            callID: 'call-2',
            tool: 'edit',
            state: {
              status: 'error',
              input: { file_path: 'src/checkout.ts' },
              error: 'write failed api_key=supersecret123',
              time: { start: 3, end: 4 }
            }
          }
        ],
        createdAt: 3_000
      },
      'thread-1'
    )
    const page = await service.loadThreadMessages('thread-1', 10)
    const assistant = page.messages.find((message) => message.id === 'msg-3')
    expect(assistant?.actions).toHaveLength(2)
    expect(assistant?.actions?.[0]).toContain('ran a shell command bun test')
    expect(assistant?.actions?.[0]).toContain('ok 12 tests')
    expect(assistant?.actions?.[1]).toContain('[failed]')
    expect(assistant?.actions?.[1]).toContain('edited a file src/checkout.ts')
    expect(assistant?.actions?.[1]).toContain('[REDACTED]')
    expect(assistant?.actions?.[1]).not.toContain('supersecret123')
  })

  it('bounds a whole page, not only each message', async () => {
    const { service, db } = await createServiceWithDb()
    const messageRepo = new AgentMessageRepo(db)
    for (let index = 3; index <= 32; index += 1) {
      await messageRepo.upsert(
        {
          id: `msg-${index}`,
          role: 'assistant',
          parts: [
            {
              type: 'text',
              id: `p${index}`,
              messageID: `msg-${index}`,
              text: 'x'.repeat(20_000)
            }
          ],
          createdAt: index * 1_000
        },
        'thread-1'
      )
    }
    const page = await service.loadThreadMessages('thread-1', 120)
    const characters = page.messages.reduce((total, message) => total + message.text.length, 0)
    expect(characters).toBeLessThanOrEqual(60_000)
    expect(page.messages.length).toBeLessThan(30)
    // The newest end is what survives, and the cursor still walks further back.
    expect(page.messages.at(-1)?.id).toBe('msg-32')
    expect(page.hasOlder).toBe(true)
    expect(page.nextBeforeId).toBe(page.messages[0]?.id)
    expect(page.note).toContain('before_id')
  })

  it('reads one checkpoint window by id', async () => {
    const { service, db } = await createServiceWithDb()
    const messageRepo = new AgentMessageRepo(db)
    for (let index = 3; index <= 6; index += 1) {
      await messageRepo.upsert(
        {
          id: `msg-${index}`,
          role: 'user',
          parts: [
            { type: 'text', id: `p${index}`, messageID: `msg-${index}`, text: `Request ${index}` }
          ],
          createdAt: index * 1_000
        },
        'thread-1'
      )
    }
    const checkpoints = new ThreadCheckpointRepo(db)
    const first = checkpoints.create({
      threadId: 'thread-1',
      kind: 'auto',
      harnessId: 'pi',
      sessionId: 'session-1',
      createdAt: 2_500
    })
    checkpoints.close(first.id, { closedAt: 3_000 })
    const second = checkpoints.create({
      threadId: 'thread-1',
      kind: 'auto',
      harnessId: 'pi',
      sessionId: 'session-2',
      createdAt: 6_500
    })
    checkpoints.close(second.id, { closedAt: 6_500 })

    const window = await service.loadThreadMessages('thread-1', 40, undefined, second.id)
    expect(window.checkpointId).toBe(second.id)
    expect(window.messages.map((message) => message.id)).toEqual(['msg-4', 'msg-5', 'msg-6'])

    const earlier = await service.loadThreadMessages('thread-1', 40, undefined, first.id)
    expect(earlier.messages.map((message) => message.id)).toEqual(['msg-1', 'msg-2', 'msg-3'])

    await expect(service.loadThreadMessages('thread-1', 40, undefined, 'missing')).rejects.toThrow(
      /No checkpoint missing in thread thread-1/u
    )
  })

  it('reads bounded redacted entries from an allow-listed log file', async () => {
    const dayDirectory = join(configRoot, 'logs', logDayName())
    mkdirSync(dayDirectory, { recursive: true })
    writeFileSync(
      join(dayDirectory, MAIN_LOG_FILE),
      [
        JSON.stringify({ timestamp: '2026-08-29T10:00:00Z', level: 'info', message: 'started' }),
        JSON.stringify({
          timestamp: '2026-08-29T10:01:00Z',
          level: 'error',
          message: 'failed api_key=supersecret123'
        }),
        'not-json-garbage'
      ].join('\n')
    )
    const service = await createService()
    const result = await service.readLog('logs/main.jsonl', { level: 'error', limit: 10 })
    expect(result.file).toBe(`logs/${logDayName()}/${MAIN_LOG_FILE}`)
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]?.level).toBe('error')
    expect(result.entries[0]?.message).toContain('[REDACTED]')
    expect(result.entries[0]?.message).not.toContain('supersecret123')
    expect(result.truncated).toBe(false)
  })

  it('rejects log files outside the allow-list and still reads a pre-split flat file', async () => {
    const service = await createService()
    await expect(service.readLog('../../etc/passwd')).rejects.toThrow(/not readable/iu)
    await expect(service.readLog('config.json')).rejects.toThrow(/not readable/iu)
    // A log tree written before the day split keeps every sink flat under `logs/`.
    writeFileSync(
      join(configRoot, 'logs', 'error.log'),
      '[2026-08-29T10:00:00Z] [error] legacy line\n'
    )
    const legacy = await service.readLog('logs/error.log')
    expect(legacy.file).toBe('logs/error.log')
    expect(legacy.entries[0]?.message).toContain('legacy line')
  })

  it('returns empty entries when the log file does not exist', async () => {
    const service = await createService()
    const result = await service.readLog('logs/error.log')
    expect(result.entries).toEqual([])
    expect(result.truncated).toBe(false)
    expect(result.file).toBe(`logs/${logDayName()}/error.log`)
  })

  it('lists the schema and narrows it to one table', async () => {
    const service = await createService()
    const all = service.listSchema()
    expect(all.tables.length).toBeGreaterThan(0)
    expect(all.tables.some((table) => table.name === 'threads')).toBe(true)
    expect(all.tables.every((table) => !table.name.startsWith('sqlite_'))).toBe(true)

    const narrowed = service.listSchema('threads')
    expect(narrowed.tables.map((table) => table.name)).toEqual(['threads'])
    const columns = narrowed.tables[0]?.columns ?? []
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['id', 'project_id', 'title', 'status'])
    )
    const id = columns.find((column) => column.name === 'id')
    expect(id?.primaryKey).toBe(true)
  })

  it('runs a bounded read-only SELECT with redacted values and bound params', async () => {
    const service = await createProbeTable(3)
    const result = service.runQuery('SELECT n, label FROM probe WHERE n > ? ORDER BY n', [1])
    expect(result.columns).toEqual(['n', 'label'])
    expect(result.rows.map((row) => row['n'])).toEqual([2, 3])
    expect(result.rowCount).toBe(2)
    expect(result.truncated).toBe(false)
    // The enforced cap is visible in the executed statement.
    expect(result.sql).toContain('LIMIT')

    const secretRow = service.runQuery('SELECT label FROM probe WHERE n = 1')
    expect(secretRow.rows[0]?.['label']).toContain('[REDACTED]')
    expect(secretRow.rows[0]?.['label']).not.toContain('supersecret123')
  })

  it('caps query rows and reports truncation', async () => {
    const service = await createProbeTable(250)
    const result = service.runQuery('SELECT n FROM probe')
    expect(result.rowCount).toBe(200)
    expect(result.truncated).toBe(true)
    expect(result.note).toContain('200 rows')
  })

  it('rejects writes, multi-statement input, and disallowed pragmas', async () => {
    const service = await createProbeTable(2)
    const rejections: Array<[string, RegExp]> = [
      ['DELETE FROM probe', /read-only SELECT/iu],
      ['UPDATE probe SET n = 9', /read-only SELECT/iu],
      ['DROP TABLE probe', /read-only SELECT/iu],
      ['INSERT INTO probe (n) VALUES (1)', /read-only SELECT/iu],
      ["ATTACH DATABASE ':memory:' AS other", /read-only SELECT/iu],
      ['SELECT * FROM probe; DROP TABLE probe', /exactly one statement/iu],
      ["SELECT load_extension('evil')", /not allowed/iu],
      ['PRAGMA writable_schema = ON', /not allowed/iu]
    ]
    for (const [sql, pattern] of rejections) {
      expect(() => service.runQuery(sql)).toThrow(pattern)
    }
    // Nothing was written or dropped.
    expect(service.runQuery('SELECT COUNT(*) AS total FROM probe').rows[0]?.['total']).toBe(2)
  })

  it('runs allowed schema pragmas for an agent that needs column detail', async () => {
    const service = await createService()
    const result = service.runQuery('PRAGMA table_info(threads)')
    expect(result.columns).toEqual(expect.arrayContaining(['name', 'type', 'notnull', 'pk']))
    expect(result.rows.map((row) => row['name'])).toEqual(
      expect.arrayContaining(['id', 'project_id', 'title'])
    )
  })
})
