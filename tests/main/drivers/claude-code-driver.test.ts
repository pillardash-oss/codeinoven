import { EventEmitter } from 'events'
import { mkdtemp, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChildProcess } from 'child_process'
import type { AgentEvent } from '../../../src/lib/types'
import { StorageEngine } from '../../../src/main/storage/storage-engine'
import { removeTempRoots } from '../../helpers/temp-root'
import { ClaudeCodeDriver, mapClaudeCodeRecord } from '../../../src/main/drivers/claude-code-driver'
import type {
  CliLineParseContext,
  CliLineParseResult,
  PersistentCliSession
} from '../../../src/main/drivers/persistent-cli-driver'
import {
  CLAUDE_LINGER_CLOSE_GRACE_MS,
  CLAUDE_LINGER_MAX_HOLD_MS
} from '../../../src/main/drivers/claude-code/claude-session-state'

const spawnMock = vi.hoisted(() => vi.fn())
const execFileMock = vi.hoisted(() => vi.fn())
vi.mock('child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('child_process')>()
  return { ...original, spawn: spawnMock, execFile: execFileMock }
})
// Default: resolve the pre-flight `claude auth status` probe as authenticated so
// existing sendPrompt tests exercise the real turn path unchanged.
execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback) =>
  callback(null, JSON.stringify({ loggedIn: true }))
)

/**
 * One turn's input pipe.
 *
 * The write reports through its callback, exactly like the real stream, so a
 * test can model a payload the harness accepts and one it never takes. `mock`
 * stays visible on both members because they are stored as spies.
 */
class FakeStdin {
  destroyed = false
  writableEnded = false

  constructor(private readonly onAccepted: () => void) {}

  write = vi.fn((_input: unknown, callback?: (error?: Error | null) => void) => {
    // A payload written to an ended stream never arrives, and the real stream
    // reports that through this callback instead of throwing.
    if (this.writableEnded || this.destroyed) {
      callback?.(new Error('write after end'))
      return
    }
    this.onAccepted()
    callback?.()
  })

  end = vi.fn(() => {
    this.writableEnded = true
  })
}

class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  authConfirmed = false
  stdin = new FakeStdin(() => this.confirmAuthentication())
  killed = false

  /** Model the real CLI: the first stream record proves authentication. */
  private confirmAuthentication(): void {
    if (this.authConfirmed) return
    this.authConfirmed = true
    this.stdout.emit(
      'data',
      Buffer.from('{"type":"stream_event","event":{"type":"message_start"}}\n')
    )
  }

  kill(): boolean {
    this.killed = true
    this.emit('exit', null, 'SIGTERM')
    return true
  }
}

const roots: string[] = []
afterEach(async () => {
  spawnMock.mockReset()
  execFileMock.mockReset()
  execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback) =>
    callback(null, JSON.stringify({ loggedIn: true }))
  )
  // A turn persists its session record after `exit` is emitted (the driver's
  // exit handler drains the process before writing `drivers/<id>/sessions`), so a
  // test that ends right after emitting an exit can still be writing while the
  // temp root goes away. `rm` recreates nothing but its recursive walk does race
  // that write's temp file, which is how it fails with ENOTEMPTY; the shared
  // helper retries it.
  await removeTempRoots(roots.splice(0))
})

async function storage(): Promise<StorageEngine> {
  const root = await mkdtemp(join(tmpdir(), 'codeinoven-claude-driver-'))
  roots.push(root)
  const instance = new StorageEngine(root)
  await instance.initialize()
  return instance
}

/** Feed one batch of stream-json records to a fake CLI process. */
function emitRecords(child: FakeChild, records: Record<string, unknown>[]): void {
  child.stdout.emit(
    'data',
    Buffer.from(
      records
        .map((record) => JSON.stringify(record))
        .join('\n')
        .concat('\n')
    )
  )
}

/** One assistant record carrying the given tool-use blocks. */
function assistantToolUseRecord(
  messageId: string,
  ...blocks: Record<string, unknown>[]
): Record<string, unknown> {
  return {
    type: 'assistant',
    session_id: 'native-1',
    message: { id: messageId, role: 'assistant', content: blocks }
  }
}

/** One user record carrying a tool result for `callId`. */
function toolResultRecord(callId: string, content: string): Record<string, unknown> {
  return {
    type: 'user',
    session_id: 'native-1',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: callId, content }]
    }
  }
}

describe.skipIf(process.platform === 'win32')('ClaudeCodeDriver', () => {
  it('uses realtime stream-json input, steers, and persists the native session', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Read the project',
      attachments: [],
      allowedTools: ['question', 'read'],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: 'sonnet',
        contextWindow: 1_000_000,
        thinkingLevel: 'medium',
        permissionLevel: 'auto_review'
      }
    })
    expect(spawnMock).toHaveBeenCalledWith(
      'claude',
      expect.arrayContaining([
        '-p',
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--permission-prompt-tool',
        'stdio',
        '--verbose',
        '--include-partial-messages',
        '--forward-subagent-text',
        '--model',
        'sonnet[1m]',
        '--tools',
        'AskUserQuestion,Read',
        '--permission-mode',
        'manual'
      ]),
      expect.objectContaining({
        env: expect.objectContaining({
          CLAUDE_CODE_DISABLE_1M_CONTEXT: '0',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_ENABLE_TODO_TOOLS: '1'
        })
      })
    )
    expect(child.stdin.write).toHaveBeenCalledWith(
      `${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'Read the project' },
        parent_tool_use_id: null
      })}\n`
    )
    expect(child.stdin.end).not.toHaveBeenCalled()
    await driver.steerPrompt('/project', {
      sessionId,
      text: 'Focus on the renderer',
      attachments: [],
      userMessageId: 'steer-1'
    })
    expect(child.stdin.write.mock.calls.at(-1)?.[0]).toBe(
      `${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'Focus on the renderer' },
        parent_tool_use_id: null,
        priority: 'now'
      })}\n`
    )
    child.stdout.emit(
      'data',
      Buffer.from(
        '{"type":"system","subtype":"init","session_id":"native-1"}\n{"type":"result","subtype":"success","session_id":"native-1"}\n'
      )
    )
    // The interrupted message's result is not the end of the turn: the steer
    // still runs tools whose permission answers travel on this stdin.
    expect(child.stdin.end).not.toHaveBeenCalled()
    child.stdout.emit(
      'data',
      Buffer.from('{"type":"result","subtype":"success","session_id":"native-1"}\n')
    )
    expect(child.stdin.end).toHaveBeenCalledOnce()
    child.emit('exit', 0, null)
    const next = new FakeChild()
    spawnMock.mockReturnValue(next as unknown as ChildProcess)
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Continue',
      attachments: [],
      settings: {
        contextWindow: 200_000,
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: 'sonnet',
        thinkingLevel: 'medium',
        permissionLevel: 'auto_review'
      }
    })
    expect(spawnMock).toHaveBeenLastCalledWith(
      'claude',
      expect.arrayContaining(['--resume', 'native-1', '--permission-mode', 'manual']),
      expect.objectContaining({
        env: expect.objectContaining({ CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' })
      })
    )
    next.emit('exit', 0, null)
  })

  it('answers whether a live turn exists across the process boundary', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    expect(driver.hasActiveTurn(sessionId)).toBe(false)
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Read the project',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: 'sonnet',
        contextWindow: 200_000,
        thinkingLevel: 'medium',
        permissionLevel: 'auto_review'
      }
    })
    expect(driver.hasActiveTurn(sessionId)).toBe(true)
    // The turn's process is the only thing that makes the turn live: once it
    // exits, a message arriving before the idle event must read as a next turn
    // rather than a steer into a turn that is already over.
    child.emit('exit', 0, null)
    await vi.waitFor(() => expect(driver.hasActiveTurn(sessionId)).toBe(false))
  })

  it('does not serialize unrelated Claude process startup', async () => {
    const mainChild = new FakeChild()
    const titleChild = new FakeChild()
    spawnMock
      .mockReturnValueOnce(mainChild as unknown as ChildProcess)
      .mockReturnValueOnce(titleChild as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const mainSessionId = await driver.createSession('/project', 'Main thread')
    const titleSessionId = await driver.createSession('/project', 'Thread title')
    const settings = {
      harnessId: 'claude-code',
      providerId: 'anthropic',
      modelId: 'haiku',
      thinkingLevel: 'minimal',
      permissionLevel: 'auto_review'
    } as const

    await driver.sendPrompt('/project', {
      sessionId: mainSessionId,
      text: 'Main request',
      attachments: [],
      settings
    })
    const titleStart = driver.sendPrompt('/project', {
      sessionId: titleSessionId,
      text: 'Generate title',
      attachments: [],
      settings
    })

    await titleStart
    expect(spawnMock).toHaveBeenCalledTimes(2)
    expect(mainChild.killed).toBe(false)
    mainChild.emit('exit', 0, null)
    titleChild.emit('exit', 0, null)
  })

  it('maps tool use, results, and quota failures into events', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const events: AgentEvent[] = []
    driver.onEvent((event) => events.push(event))
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Run tests',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    child.stdout.emit(
      'data',
      Buffer.from(
        '{"type":"assistant","session_id":"native-1","message":{"id":"assistant-1","content":[{"type":"tool_use","id":"tool-1","name":"Bash","input":{"command":"bun run test"}}]}}\n{"type":"user","session_id":"native-1","message":{"content":[{"type":"tool_result","tool_use_id":"tool-1","content":"ok"}]}}\n{"type":"result","subtype":"error_during_execution","result":"You\'ve hit your session limit · resets 3:40pm (Africa/Lagos)","session_id":"native-1"}\n'
      )
    )
    child.emit('exit', 1, null)
    // Wait for the async exit handler (including session persistence) to
    // settle before the test returns, so afterEach's tmpdir cleanup never
    // races an in-flight write and fails with ENOTEMPTY.
    await vi.waitFor(() => expect(events.some((event) => event.type === 'session.idle')).toBe(true))
    expect(events.map((event) => event.type)).toContain('message.part.updated')
    expect(events.map((event) => event.type)).toContain('message.completed')
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'message.completed',
        issue: expect.objectContaining({ kind: 'quota', retryAt: expect.any(Number) })
      })
    )
    expect(
      events.some(
        (event) => event.type === 'session.error' && event.error?.includes('process exited')
      )
    ).toBe(false)
  })

  it('reports the weekly cap, not the exit code, when a refused turn ends non-zero', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const events: AgentEvent[] = []
    driver.onEvent((event) => events.push(event))
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Fix it',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    const notice = "You've hit your weekly limit · resets 6am (Africa/Lagos)"
    const records = [
      '{"type":"rate_limit_event","session_id":"native-1","rate_limit_info":{"status":"rejected","resetsAt":1795842000,"rateLimitType":"seven_day"}}',
      `{"type":"assistant","session_id":"native-1","message":{"id":"assistant-1","content":[{"type":"text","text":"${notice}"}]}}`,
      `{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"native-1","result":"${notice}"}`
    ]
    child.stdout.emit('data', Buffer.from(`${records.join('\n')}\n`))
    child.emit('exit', 1, null)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'session.idle')).toBe(true))
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'message.completed',
        issue: expect.objectContaining({ kind: 'quota', retryAt: 1_795_842_000_000 })
      })
    )
    expect(
      events.some(
        (event) => event.type === 'session.error' && event.error?.includes('process exited')
      )
    ).toBe(false)
  })

  it('keeps the structured limit outcome when a later assistant record reports only "working"', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const events: AgentEvent[] = []
    driver.onEvent((event) => events.push(event))
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Fix it',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    const records = [
      '{"type":"rate_limit_event","session_id":"native-1","rate_limit_info":{"status":"rejected","resetsAt":1795842000,"rateLimitType":"seven_day"}}',
      '{"type":"assistant","session_id":"native-1","message":{"id":"assistant-1","content":[{"type":"text","text":"Partial answer"}]}}',
      '{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"native-1","result":"Claude Code stopped early"}'
    ]
    child.stdout.emit('data', Buffer.from(`${records.join('\n')}\n`))
    child.emit('exit', 1, null)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'session.idle')).toBe(true))
    expect(
      events.some(
        (event) => event.type === 'session.error' && event.error?.includes('process exited')
      )
    ).toBe(false)
  })

  it('maps Claude Agent delegation and child output into one subagent lifecycle', () => {
    const session: PersistentCliSession = {
      id: 'session-1',
      title: 'Claude thread',
      projectPathHash: 'hash',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    const started = mapClaudeCodeRecord(
      {
        type: 'assistant',
        session_id: 'native-1',
        message: {
          id: 'assistant-1',
          content: [
            {
              type: 'tool_use',
              id: 'agent-call-1',
              name: 'Agent',
              input: {
                subagent_type: 'Explore',
                description: 'Trace the renderer',
                prompt: 'Find the rendering path'
              }
            }
          ]
        }
      },
      { sessionId: 'session-1', session }
    )
    const startMessage = started?.messages?.[0]
    expect(startMessage?.parts[0]).toEqual(
      expect.objectContaining({
        type: 'subagent',
        callID: 'agent-call-1',
        activity: expect.objectContaining({
          status: 'pending',
          agent: 'Explore',
          description: 'Trace the renderer',
          providerTaskId: 'agent-call-1'
        })
      })
    )
    if (startMessage) session.messages.push(startMessage)

    const child = mapClaudeCodeRecord(
      {
        type: 'assistant',
        session_id: 'native-1',
        parent_tool_use_id: 'agent-call-1',
        message: { id: 'child-1', content: [{ type: 'text', text: 'Renderer path found.' }] }
      },
      { sessionId: 'session-1', session }
    )
    expect(child?.events).toContainEqual(
      expect.objectContaining({
        type: 'message.part.updated',
        part: expect.objectContaining({
          type: 'subagent',
          activity: expect.objectContaining({ status: 'running', output: 'Renderer path found.' })
        })
      })
    )

    const completed = mapClaudeCodeRecord(
      {
        type: 'user',
        session_id: 'native-1',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'agent-call-1', content: 'Final findings' }]
        }
      },
      { sessionId: 'session-1', session }
    )
    expect(completed?.events).toContainEqual(
      expect.objectContaining({
        type: 'message.part.updated',
        part: expect.objectContaining({
          type: 'subagent',
          activity: expect.objectContaining({ status: 'completed', output: 'Final findings' })
        })
      })
    )
  })

  it('keeps one text part when Claude re-emits a message with a shifted block layout', () => {
    const session: PersistentCliSession = {
      id: 'session-1',
      title: 'Claude thread',
      projectPathHash: 'hash',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    const context: CliLineParseContext = { sessionId: 'session-1', session }
    const prose = 'Writing a scratch reproduction against the real checkpoint manager.'

    const streamed = mapClaudeCodeRecord(
      {
        type: 'assistant',
        session_id: 'native-1',
        message: {
          id: 'assistant-1',
          content: [
            { type: 'thinking', thinking: 'Plan the reproduction.' },
            { type: 'text', text: prose }
          ]
        }
      },
      context
    )
    const streamedMessage = streamed?.messages?.[0]
    expect(streamedMessage).toBeDefined()
    if (streamedMessage) session.messages.push(streamedMessage)

    const settled = mapClaudeCodeRecord(
      {
        type: 'assistant',
        session_id: 'native-1',
        message: {
          id: 'assistant-1',
          content: [
            { type: 'text', text: prose },
            { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }
          ]
        }
      },
      context
    )
    const textParts = settled?.messages?.[0]?.parts.filter((part) => part.type === 'text') ?? []
    expect(textParts).toHaveLength(1)
    expect(textParts[0]).toEqual(expect.objectContaining({ type: 'text', text: prose }))
    expect(settled?.messages?.[0]?.parts.filter((part) => part.type === 'tool')).toHaveLength(1)
  })

  it('maps Claude compact boundaries into automatic compaction activity', () => {
    const result = mapClaudeCodeRecord(
      {
        type: 'system',
        subtype: 'compact_boundary',
        session_id: 'native-1',
        uuid: 'compact-1',
        compact_metadata: { trigger: 'auto', pre_tokens: 180000 }
      },
      {
        sessionId: 'session-1',
        session: {
          id: 'session-1',
          title: 'Claude thread',
          projectPathHash: 'hash',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      }
    )
    expect(result?.events).toContainEqual(
      expect.objectContaining({
        type: 'message.part.updated',
        part: expect.objectContaining({ type: 'compaction', auto: true, overflow: true })
      })
    )
    expect(result?.events).toContainEqual(
      expect.objectContaining({ type: 'message.completed', compaction: true })
    )
  })

  it('maps Claude authentication_failed metadata to a structured authentication issue', () => {
    const result = mapClaudeCodeRecord(
      {
        type: 'assistant',
        error: 'authentication_failed',
        session_id: 'native-auth',
        message: {
          id: 'assistant-auth',
          content: [{ type: 'text', text: 'Provider-supplied failure text' }]
        }
      },
      {
        sessionId: 'title-session',
        session: {
          id: 'title-session',
          title: 'Thread title',
          projectPathHash: 'hash',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      }
    )

    expect(result?.events).toContainEqual(
      expect.objectContaining({
        type: 'message.completed',
        issue: expect.objectContaining({ kind: 'authentication' })
      })
    )
  })

  it('streams supported prompt attachments as Claude content blocks', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const root = await mkdtemp(join(tmpdir(), 'codeinoven-claude-attachment-'))
    roots.push(root)
    const image = join(root, 'a.png')
    await writeFile(image, Buffer.from('image-bytes'))
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Inspect this',
      attachments: [{ mime: 'image/png', url: image, filename: 'a.png' }],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    expect(child.stdin.write).toHaveBeenCalledWith(
      `${JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this' },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: Buffer.from('image-bytes').toString('base64')
              }
            }
          ]
        },
        parent_tool_use_id: null
      })}\n`
    )
    child.emit('exit', 0, null)
  })

  it('surfaces current Claude task tools so the shared todo UI can aggregate them', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const events: AgentEvent[] = []
    driver.onEvent((event) => events.push(event))
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Plan the work',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'assistant',
          session_id: 'native-1',
          message: {
            id: 'assistant-1',
            content: [
              {
                type: 'tool_use',
                id: 'tool-task-1',
                name: 'TaskCreate',
                input: {
                  subject: 'Wire UI',
                  description: 'Connect the shared todo card.',
                  activeForm: 'Wiring UI'
                }
              }
            ]
          }
        })}\n`
      )
    )
    const part = events
      .filter((event) => event.type === 'message.part.updated')
      .map((event) => event.part)
      .find((candidate) => candidate.type === 'tool' && candidate.tool === 'TaskCreate')
    expect(part).toBeDefined()
    child.emit('exit', 0, null)
  })

  it('surfaces a native can_use_tool control_request as permission.asked and replies correctly', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const events: AgentEvent[] = []
    driver.onEvent((event) => events.push(event))
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Delete a file',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'perm-1',
          session_id: 'native-1',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            input: { command: 'rm file.txt' }
          }
        })}\n`
      )
    )
    const permissionEvent = events.find((event) => event.type === 'permission.asked')
    expect(permissionEvent).toBeDefined()
    if (!permissionEvent || permissionEvent.type !== 'permission.asked')
      throw new Error('unreachable')
    expect(permissionEvent.permission.permission).toBe('Bash')

    await driver.replyPermission(
      '/project',
      permissionEvent.permission.id,
      'once',
      undefined,
      sessionId
    )
    const lastWrite = child.stdin.write.mock.calls.at(-1)?.[0] as string
    expect(lastWrite).toBeDefined()
    const parsed = JSON.parse(lastWrite)
    expect(parsed.type).toBe('control_response')
    expect(parsed.response.request_id).toBe('perm-1')
    expect(parsed.response.response.behavior).toBe('allow')
    expect(parsed.response.response.updatedInput).toEqual({ command: 'rm file.txt' })

    child.emit('exit', 0, null)
  })

  it('carries a "provide alternative" reply as a deny + message on the live process, without killing it', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const events: AgentEvent[] = []
    driver.onEvent((event) => events.push(event))
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Delete a file',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'perm-2',
          session_id: 'native-1',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            input: { command: 'rm file.txt' }
          }
        })}\n`
      )
    )
    const permissionEvent = events.find((event) => event.type === 'permission.asked')
    expect(permissionEvent).toBeDefined()
    if (!permissionEvent || permissionEvent.type !== 'permission.asked')
      throw new Error('unreachable')

    // Mirrors ChatEngine.replyPermission: an alternative always resolves as 'reject'
    // and carries the user's instruction as the SDK's canUseTool `message` field, so
    // Claude denies the tool call but keeps streaming the same turn (see
    // src/main/chat/chat-engine.ts:6887-6900) instead of the process being killed.
    await driver.replyPermission(
      '/project',
      permissionEvent.permission.id,
      'reject',
      'Use the archive folder instead of deleting the file.',
      sessionId
    )
    const lastWrite = child.stdin.write.mock.calls.at(-1)?.[0] as string
    expect(lastWrite).toBeDefined()
    const parsed = JSON.parse(lastWrite)
    expect(parsed.type).toBe('control_response')
    expect(parsed.response.request_id).toBe('perm-2')
    expect(parsed.response.response.behavior).toBe('deny')
    expect(parsed.response.response.message).toBe(
      'Use the archive folder instead of deleting the file.'
    )
    // The process must still be alive: this is a continuation, not an abort.
    expect(child.killed).toBe(false)

    child.emit('exit', 0, null)
  })

  it('waits for complete AskUserQuestion input and upgrades its native reply transport', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const events: AgentEvent[] = []
    driver.onEvent((event) => events.push(event))
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Pick an approach',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'stream_event',
          session_id: 'native-1',
          event: {
            type: 'message_start',
            message: { id: 'assistant-1', content: [] }
          }
        })}\n${JSON.stringify({
          type: 'stream_event',
          session_id: 'native-1',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'tool-question-1',
              name: 'AskUserQuestion',
              input: {}
            }
          }
        })}\n`
      )
    )
    expect(events.some((event) => event.type === 'question.asked')).toBe(false)

    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'assistant',
          session_id: 'native-1',
          message: {
            id: 'assistant-1',
            content: [
              {
                type: 'tool_use',
                id: 'tool-question-1',
                name: 'AskUserQuestion',
                input: {
                  questions: [{ question: 'Which approach?', options: ['A', 'B'] }]
                }
              }
            ]
          }
        })}\n`
      )
    )
    // AskUserQuestion tool_use is intentionally not promoted to question.asked
    // (handled exclusively via can_use_tool control request to avoid duplicate).
    expect(events.some((event) => event.type === 'question.asked')).toBe(false)

    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'question-1',
          session_id: 'native-1',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'AskUserQuestion',
            input: {
              questions: [{ question: 'Which approach?', options: ['A', 'B'] }]
            }
          }
        })}\n`
      )
    )
    const questionEvent = events.find((event) => event.type === 'question.asked')
    expect(questionEvent).toBeDefined()
    if (!questionEvent || questionEvent.type !== 'question.asked') throw new Error('unreachable')
    expect(questionEvent.questions[0]?.prompt).toBe('Which approach?')
    const questionEvents = events.filter((event) => event.type === 'question.asked')
    expect(questionEvents).toHaveLength(1)

    await driver.replyToQuestion('/project', sessionId, questionEvent.requestId, [['A']])
    const lastWrite = child.stdin.write.mock.calls.at(-1)?.[0] as string
    expect(lastWrite).toBeDefined()
    const parsed = JSON.parse(lastWrite)
    expect(parsed.type).toBe('control_response')
    expect(parsed.response.request_id).toBe('question-1')
    expect(parsed.response.response).toMatchObject({
      behavior: 'allow',
      updatedInput: { answers: { 'Which approach?': 'A' } }
    })

    child.emit('exit', 0, null)
  })

  /**
   * A background agent keeps asking this process for tools long after the
   * parent turn's result, and every answer travels back on stdin. Closing it
   * on a silence timer ended that pipe under a live turn, which is what made
   * each later tool call fail with "AbortError: Stream closed".
   */
  it('keeps the turn input open while a background agent can still ask for tools', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Run the build in the background',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    child.stdout.emit(
      'data',
      Buffer.from(
        [
          { type: 'system', subtype: 'init', session_id: 'native-1' },
          {
            type: 'assistant',
            session_id: 'native-1',
            message: {
              id: 'msg-bg',
              role: 'assistant',
              content: [
                {
                  type: 'tool_use',
                  id: 'call-bg-1',
                  name: 'Task',
                  input: { run_in_background: true, description: 'Long build', prompt: 'build' }
                }
              ]
            }
          },
          { type: 'result', subtype: 'success', session_id: 'native-1' }
        ]
          .map((record) => JSON.stringify(record))
          .join('\n')
          .concat('\n')
      )
    )
    expect(child.stdin.end).not.toHaveBeenCalled()

    // The agent finishes: its notification ends a turn of its own, and that
    // result is the first record that proves nothing is left to ask.
    child.stdout.emit(
      'data',
      Buffer.from(
        [
          {
            type: 'user',
            session_id: 'native-1',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'call-bg-1', content: 'done' }]
            }
          },
          { type: 'result', subtype: 'success', session_id: 'native-1' }
        ]
          .map((record) => JSON.stringify(record))
          .join('\n')
          .concat('\n')
      )
    )
    expect(child.stdin.end).toHaveBeenCalledOnce()
    child.emit('exit', 0, null)
  })

  /**
   * A background agent that never reports back leaves the CLI waiting on a
   * promise nothing will settle: the turn shows working forever. The guard
   * exists to end exactly that turn, so a silent agent must not hold the pipe.
   */
  it('ends a finished turn whose background agent never reports back', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Run the build in the background',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    vi.useFakeTimers()
    try {
      emitRecords(child, [
        { type: 'system', subtype: 'init', session_id: 'native-1' },
        assistantToolUseRecord('msg-bg', {
          type: 'tool_use',
          id: 'call-bg-1',
          name: 'Task',
          input: { run_in_background: true, description: 'Long build', prompt: 'build' }
        }),
        { type: 'result', subtype: 'success', session_id: 'native-1' }
      ])
      // The result armed the guard but did not close: the agent may still talk.
      expect(child.stdin.end).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(CLAUDE_LINGER_CLOSE_GRACE_MS - 1)
      expect(child.stdin.end).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(child.stdin.end).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
    child.emit('exit', 0, null)
  })

  /**
   * A tool call in flight is real work, and a build can keep the CLI silent for
   * far longer than the grace. No deadline may end such a turn: the guard reads
   * the pending tool call and re-arms instead.
   */
  it('never ends a turn while a tool call is still running', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Build and test the app',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    vi.useFakeTimers()
    try {
      emitRecords(child, [
        { type: 'system', subtype: 'init', session_id: 'native-1' },
        assistantToolUseRecord(
          'msg-work',
          {
            type: 'tool_use',
            id: 'call-bg-1',
            name: 'Task',
            input: { run_in_background: true, description: 'Long build', prompt: 'build' }
          },
          { type: 'tool_use', id: 'call-bash-1', name: 'Bash', input: { command: 'bun run build' } }
        ),
        { type: 'result', subtype: 'success', session_id: 'native-1' }
      ])
      // Every deadline, plus a margin, while the tool runs.
      await vi.advanceTimersByTimeAsync(CLAUDE_LINGER_MAX_HOLD_MS * 3)
      expect(child.stdin.end).not.toHaveBeenCalled()

      // The tool finishes, the agent reports, and the turn is over.
      emitRecords(child, [
        toolResultRecord('call-bash-1', 'build ok'),
        { type: 'result', subtype: 'success', session_id: 'native-1' }
      ])
      expect(child.stdin.end).not.toHaveBeenCalled()
      emitRecords(child, [
        toolResultRecord('call-bg-1', 'done'),
        { type: 'result', subtype: 'success', session_id: 'native-1' }
      ])
      expect(child.stdin.end).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
    child.emit('exit', 0, null)
  })

  /**
   * A turn blocked on the user is waiting for a person, not wedged. The guard
   * must not end it, however long the answer takes.
   */
  it('never ends a turn that is waiting on the user', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Run the build in the background',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    vi.useFakeTimers()
    try {
      emitRecords(child, [
        { type: 'system', subtype: 'init', session_id: 'native-1' },
        assistantToolUseRecord('msg-bg', {
          type: 'tool_use',
          id: 'call-bg-1',
          name: 'Task',
          input: { run_in_background: true, description: 'Long build', prompt: 'build' }
        }),
        {
          type: 'control_request',
          request_id: 'permission-1',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            input: { command: 'rm -rf build' }
          }
        },
        { type: 'result', subtype: 'success', session_id: 'native-1' }
      ])
      await vi.advanceTimersByTimeAsync(CLAUDE_LINGER_MAX_HOLD_MS * 3)
      expect(child.stdin.end).not.toHaveBeenCalled()

      await driver.replyPermission('/project', 'permission-1', 'once', undefined, sessionId)
      expect(child.stdin.write).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
    child.emit('exit', 0, null)
  })

  /**
   * A command the CLI moved to the background is the CLI's own job, not the
   * turn's.
   *
   * The tool result that names it ends the call that started it, so nothing
   * looks live any more and the model's next result used to close the turn's
   * input. But the same process stays alive to run that command and wakes
   * itself when it ends, and every approval in that wake needs this pipe. This
   * is the shape of the incident it comes from: a 120s test command moved to the
   * background, the model said "I'll commit once it reports back", and both
   * commits then failed with `AbortError: Stream closed` because the CLI could
   * no longer ask.
   */
  it('keeps the turn input open for a command the CLI moved to the background', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Run the shell tests',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    emitRecords(child, [
      { type: 'system', subtype: 'init', session_id: 'native-1' },
      assistantToolUseRecord('msg-bg', {
        type: 'tool_use',
        id: 'call-bg-1',
        name: 'Bash',
        input: { command: 'bun run test:unit' }
      }),
      toolResultRecord(
        'call-bg-1',
        'Command did not complete within its 120s timeout and was moved to the background ' +
          '(ID: bgb993f39). Output is being written to: /tmp/tasks/bgb993f39.output'
      ),
      { type: 'result', subtype: 'success', session_id: 'native-1' }
    ])
    // The turn yielded, but the CLI is still running that command for it.
    expect(child.stdin.end).not.toHaveBeenCalled()

    // The command ends: the CLI resumes itself with a user message of its own.
    emitRecords(child, [
      {
        type: 'user',
        session_id: 'native-1',
        message: {
          role: 'user',
          content: 'Background command "bun run test:unit" completed with exit code 0'
        }
      },
      {
        type: 'control_request',
        request_id: 'permission-commit',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'git add -A && git commit -m fix' }
        }
      }
    ])
    // The approval the wake needs is still deliverable: that is the whole point.
    await driver.replyPermission('/project', 'permission-commit', 'once', undefined, sessionId)
    expect(child.stdin.writableEnded).toBe(false)
    expect(child.stdin.write).toHaveBeenCalled()

    emitRecords(child, [{ type: 'result', subtype: 'success', session_id: 'native-1' }])
    expect(child.stdin.end).toHaveBeenCalledOnce()
    child.emit('exit', 0, null)
  })

  /**
   * A backgrounded command that never reports is the one case the guard exists
   * for: the CLI waits on a promise nothing will settle, so the turn shows
   * working forever. The grace still ends it, exactly as it does for a silent
   * background agent.
   */
  it('ends a turn whose backgrounded command never reports back', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Run the shell tests',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    vi.useFakeTimers()
    try {
      emitRecords(child, [
        { type: 'system', subtype: 'init', session_id: 'native-1' },
        assistantToolUseRecord('msg-bg', {
          type: 'tool_use',
          id: 'call-bg-1',
          name: 'Bash',
          input: { command: 'bun run test:unit', run_in_background: true }
        }),
        toolResultRecord(
          'call-bg-1',
          'Command running in background with ID: bgb1a2b3. Output is being written to: /tmp/tasks/bgb1a2b3.output'
        ),
        { type: 'result', subtype: 'success', session_id: 'native-1' }
      ])
      expect(child.stdin.end).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(CLAUDE_LINGER_CLOSE_GRACE_MS - 1)
      expect(child.stdin.end).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(child.stdin.end).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
    child.emit('exit', 0, null)
  })

  /**
   * When the CLI reports that its permission stream was already closed, no card
   * was ever shown and no wake can land any more: the failure is about the
   * channel, not about the command.
   *
   * The turn must not keep waiting on a command it can no longer hear, so the
   * background work is settled and the next result closes the turn instead of
   * parking the process on a report that cannot arrive.
   */
  it('settles a backgrounded command when the CLI reports a closed permission stream', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Run the shell tests, then commit',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    emitRecords(child, [
      { type: 'system', subtype: 'init', session_id: 'native-1' },
      assistantToolUseRecord('msg-bg', {
        type: 'tool_use',
        id: 'call-bg-1',
        name: 'Bash',
        input: { command: 'bun run test:unit' }
      }),
      toolResultRecord(
        'call-bg-1',
        'Command did not complete within its 120s timeout and was moved to the background ' +
          '(ID: bgb993f39). Output is being written to: /tmp/tasks/bgb993f39.output'
      ),
      { type: 'result', subtype: 'success', session_id: 'native-1' }
    ])
    expect(child.stdin.end).not.toHaveBeenCalled()

    emitRecords(child, [
      assistantToolUseRecord('msg-commit', {
        type: 'tool_use',
        id: 'call-commit-1',
        name: 'Bash',
        input: { command: 'git add -A && git commit -m fix' }
      }),
      {
        type: 'user',
        session_id: 'native-1',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-commit-1',
              is_error: true,
              content:
                'Tool permission request failed: AbortError: Tool permission stream closed before response received'
            }
          ]
        }
      },
      { type: 'result', subtype: 'success', session_id: 'native-1' }
    ])
    expect(child.stdin.end).toHaveBeenCalledOnce()
    child.emit('exit', 0, null)
  })

  /**
   * A steer is part of the running turn, so it belongs on that turn's input.
   * Once the input is closed the words cannot land there any more, and the
   * message must become a new turn   which respawns the CLI and rebuilds its
   * whole environment   instead of being written into a pipe nobody reads.
   */
  it('starts a fresh turn when a steer lands after the input closed', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Read the project',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: 'sonnet',
        thinkingLevel: 'medium',
        permissionLevel: 'auto_review'
      }
    })
    child.stdout.emit(
      'data',
      Buffer.from(
        '{"type":"system","subtype":"init","session_id":"native-1"}\n{"type":"result","subtype":"success","session_id":"native-1"}\n'
      )
    )
    expect(child.stdin.end).toHaveBeenCalledOnce()
    expect(driver.acceptsSteer(sessionId)).toBe(false)
    const writesBeforeSteer = child.stdin.write.mock.calls.length

    const next = new FakeChild()
    spawnMock.mockReturnValue(next as unknown as ChildProcess)
    await driver.steerPrompt('/project', {
      sessionId,
      text: 'Focus on the renderer',
      attachments: [],
      userMessageId: 'steer-2'
    })

    // Nothing went into the dead pipe, and the new turn is a full CLI spawn
    // that resumes the same native session.
    expect(child.stdin.write.mock.calls).toHaveLength(writesBeforeSteer)
    expect(spawnMock).toHaveBeenCalledTimes(2)
    expect(spawnMock.mock.calls[1]?.[1]).toEqual(
      expect.arrayContaining(['--input-format', 'stream-json', '--resume', 'native-1'])
    )
    expect(next.stdin.write.mock.calls[0]?.[0]).toContain('Focus on the renderer')
    next.emit('exit', 0, null)
  })

  /**
   * A tool the turn can no longer answer must fail as that, within the write
   * deadline, instead of waiting on a pipe that is gone. The permission card
   * is reconciled rather than left spinning behind a dead call.
   */
  it('fails a permission reply whose turn input is gone', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const events: AgentEvent[] = []
    driver.onEvent((event) => events.push(event))
    const sessionId = await driver.createSession('/project', 'Claude thread')
    await driver.sendPrompt('/project', {
      sessionId,
      text: 'Delete a file',
      attachments: [],
      settings: {
        harnessId: 'claude-code',
        providerId: 'anthropic',
        modelId: '',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    })
    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'perm-9',
          session_id: 'native-1',
          request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm a.txt' } }
        })}\n`
      )
    )
    const permissionEvent = events.find((event) => event.type === 'permission.asked')
    if (!permissionEvent || permissionEvent.type !== 'permission.asked')
      throw new Error('unreachable')

    // The CLI ends its input under the pending prompt: nothing can reach it now.
    child.stdin.writableEnded = true

    await expect(
      driver.replyPermission(
        '/project',
        permissionEvent.permission.id,
        'once',
        undefined,
        sessionId
      )
    ).rejects.toThrow(/no longer pending/i)
    child.emit('exit', 0, null)
  })
})

describe.skipIf(process.platform === 'win32')('mapClaudeCodeRecord rate limits', () => {
  const context: CliLineParseContext = {
    sessionId: 'sess-1',
    session: {
      id: 'sess-1',
      title: 'Test',
      projectPathHash: 'hash',
      messages: [
        {
          id: 'msg-1',
          role: 'assistant',
          parts: [],
          createdAt: 1,
          harnessId: 'claude-code'
        }
      ],
      createdAt: 1,
      updatedAt: 1
    }
  }

  it('maps five_hour / seven_day windows to friendly labels with window minutes', () => {
    const result = mapClaudeCodeRecord(
      {
        type: 'rate_limit_event',
        session_id: 'native-1',
        rate_limit_info: {
          five_hour: {
            status: 'allowed',
            used_percentage: 37,
            resets_at: 1_786_089_600,
            window_duration_mins: 300
          },
          seven_day: {
            status: 'allowed',
            used_percentage: 64,
            resets_at: 1_786_507_200,
            window_duration_mins: 10_080
          }
        }
      },
      context
    )
    const usage = result?.events?.find((event) => event.type === 'usage.updated')
    const rateLimits = usage && 'rateLimits' in usage ? usage.rateLimits : undefined
    expect(rateLimits).toHaveLength(2)
    const fiveHour = rateLimits?.find((limit) => limit.id === 'five_hour')
    const weekly = rateLimits?.find((limit) => limit.id === 'seven_day')
    expect(fiveHour).toMatchObject({
      label: '5-hour limit',
      usedPercent: 37,
      windowMinutes: 300,
      resetsAt: 1_786_089_600_000
    })
    expect(weekly).toMatchObject({
      label: 'Weekly limit',
      usedPercent: 64,
      windowMinutes: 10_080
    })
  })

  it('converts fractional utilization to a percentage', () => {
    const result = mapClaudeCodeRecord(
      {
        type: 'rate_limit_event',
        session_id: 'native-1',
        rate_limit_info: {
          five_hour: { status: 'allowed', utilization: 0.21 }
        }
      },
      context
    )
    const usage = result?.events?.find((event) => event.type === 'usage.updated')
    const rateLimits = usage && 'rateLimits' in usage ? usage.rateLimits : undefined
    expect(rateLimits?.[0]).toMatchObject({ label: '5-hour limit', usedPercent: 21 })
  })
})

describe.skipIf(process.platform === 'win32')('mapClaudeCodeRecord usage-cap notices', () => {
  const context: CliLineParseContext = {
    sessionId: 'sess-limit',
    session: {
      id: 'sess-limit',
      title: 'Limit',
      projectPathHash: 'hash',
      messages: [
        {
          id: 'msg-limit',
          role: 'assistant',
          parts: [],
          createdAt: 1,
          harnessId: 'claude-code'
        }
      ],
      createdAt: 1,
      updatedAt: 1
    }
  }

  function resultRecord(result: string, rateLimits: Record<string, unknown> = {}) {
    return mapClaudeCodeRecord(
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: 'native-limit',
        result,
        rate_limits: rateLimits
      },
      context
    )
  }

  function completedIssue(parsed: CliLineParseResult | null) {
    const completed = parsed?.events?.find((event) => event.type === 'message.completed')
    return completed?.type === 'message.completed' ? completed.issue : undefined
  }

  it('classifies the weekly-cap notice with the reset time the harness reported', () => {
    const issue = completedIssue(
      resultRecord("You've hit your weekly limit · resets 6am (Africa/Lagos)", {
        seven_day: { status: 'rejected', resets_at: 1_792_000_000, window_duration_mins: 10_080 }
      })
    )
    expect(issue).toMatchObject({
      kind: 'quota',
      retryable: true,
      retryAt: 1_792_000_000_000
    })
  })

  it('classifies the five-hour cap notice as a quota issue', () => {
    const issue = completedIssue(resultRecord("You've hit your 5-hour limit · resets 3:40pm"))
    expect(issue).toMatchObject({ kind: 'quota', retryable: true })
    expect(issue?.retryAt).toBeGreaterThan(Date.now())
  })

  it('keeps a reset time from the notice when the record carries no rate-limit window', () => {
    const issue = completedIssue(
      resultRecord("You've hit your weekly limit · resets 6am (Africa/Lagos)")
    )
    expect(issue).toMatchObject({ kind: 'quota', retryable: true })
    // The notice states the clock in its own zone, so the scheduled reset must
    // land on 6am there no matter what zone this machine runs in.
    expect(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'Africa/Lagos',
        hour: '2-digit',
        hourCycle: 'h23'
      }).format(new Date(issue?.retryAt ?? 0))
    ).toBe('06')
  })
})

describe.skipIf(process.platform === 'win32')('mapClaudeCodeRecord api_retry', () => {
  const context: CliLineParseContext = {
    sessionId: 'sess-retry',
    session: {
      id: 'sess-retry',
      title: 'Retry',
      projectPathHash: 'hash',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
  }

  function retryEvent(overrides: Record<string, unknown> = {}): CliLineParseResult | null {
    return mapClaudeCodeRecord(
      {
        type: 'system',
        subtype: 'api_retry',
        session_id: 'native-retry',
        attempt: 1,
        max_retries: 4,
        retry_delay_ms: 8_000,
        error_status: 529,
        error: 'overloaded',
        ...overrides
      },
      context
    )
  }

  function waitingIssue(result: CliLineParseResult | null) {
    const event = result?.events?.[0]
    if (event?.type !== 'session.status') return undefined
    const { status } = event
    return status.state === 'waiting' ? status.issue : undefined
  }

  it('labels overloaded server retries as provider_unavailable, not a usage limit', () => {
    const issue = waitingIssue(retryEvent())
    expect(issue).toMatchObject({
      kind: 'provider_unavailable',
      harnessId: 'claude-code',
      retryable: true,
      statusCode: 529
    })
    expect(issue?.retryAt).toBeGreaterThan(Date.now())
  })

  it('labels 429 rate-limit retries as rate_limit with a retry time', () => {
    const issue = waitingIssue(
      retryEvent({ error: 'rate_limit', error_status: 429, retry_delay_ms: 15_000 })
    )
    expect(issue?.kind).toBe('rate_limit')
    expect(issue?.statusCode).toBe(429)
    expect(issue?.retryAt).toBeGreaterThan(Date.now())
  })

  it('labels connection retries (null error_status) as network', () => {
    const issue = waitingIssue(retryEvent({ error: 'unknown', error_status: null }))
    expect(issue?.kind).toBe('network')
    expect(issue?.statusCode).toBeUndefined()
  })

  it('omits retryAt when the retry is immediate', () => {
    const issue = waitingIssue(retryEvent({ retry_delay_ms: 0 }))
    expect(issue?.kind).toBe('provider_unavailable')
    expect(issue?.retryAt).toBeUndefined()
  })
})

describe.skipIf(process.platform === 'win32')('ClaudeCodeDriver readAccountUsage', () => {
  it('maps the get_usage control response to rate-limit windows', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const promise = driver.readAccountUsage('/project')
    await vi.waitFor(() =>
      expect(spawnMock).toHaveBeenCalledWith(
        'claude',
        ['--print', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'],
        expect.objectContaining({ stdio: ['pipe', 'pipe', 'ignore'] })
      )
    )
    const written = child.stdin.write.mock.calls.map(([value]) => JSON.parse(value as string))
    expect(written[0]).toMatchObject({
      type: 'control_request',
      request: { subtype: 'get_usage' }
    })
    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: 'usage',
            response: {
              subscription_type: 'pro',
              rate_limits_available: true,
              rate_limits: {
                five_hour: { utilization: 26, resets_at: '2026-08-07T16:00:00+00:00' },
                seven_day: { utilization: 29, resets_at: '2026-08-07T14:59:59+00:00' },
                extra_usage: { is_enabled: false, utilization: null },
                limits: [{ kind: 'session', percent: 100 }],
                spend: { percent: 0, enabled: false },
                member_dashboard_available: false
              }
            }
          }
        })}\n`
      )
    )
    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: 'context',
            response: { maxTokens: 967000, totalTokens: 21401, model: 'claude-sonnet-5' }
          }
        })}\n`
      )
    )
    const telemetry = await promise
    expect(telemetry?.rateLimits).toHaveLength(2)
    const fiveHour = telemetry?.rateLimits.find((limit) => limit.id === 'five_hour')
    expect(fiveHour).toMatchObject({ label: '5-hour limit', usedPercent: 26 })
    // Account-state keys with no window utilization/reset must be dropped.
    expect(telemetry?.rateLimits.map((limit) => limit.id)).not.toContain('extra_usage')
    expect(telemetry?.rateLimits.map((limit) => limit.id)).not.toContain('limits')
    expect(telemetry?.rateLimits.map((limit) => limit.id)).not.toContain('spend')
    // The probe above is a brand-new Claude process, so its `get_context_usage`
    // answer describes an empty window rather than this thread's conversation:
    // 21k of 967k is a fresh system prompt, and treating it as occupancy is
    // what dropped the meter to 1% the moment the indicator was hovered.
    // The account-wide quota still maps, and the context reading is dropped.
    expect(telemetry?.contextWindow).toBeUndefined()
    expect(telemetry?.contextUsed).toBeUndefined()
  })

  it('returns null when plan rate limits are unavailable', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child as unknown as ChildProcess)
    const driver = new ClaudeCodeDriver(await storage())
    const promise = driver.readAccountUsage('/project')
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled())
    child.stdout.emit(
      'data',
      Buffer.from(
        `${JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: 'usage',
            response: { rate_limits_available: false, rate_limits: null }
          }
        })}\n`
      )
    )
    await expect(promise).resolves.toBeNull()
  })
})
