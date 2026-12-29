import { mkdir, mkdtemp, rm } from 'fs/promises'
import type { ChildProcess } from 'child_process'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StorageEngine } from '../../../src/main/storage/storage-engine'
import { PiDriver, mapPiRecord } from '../../../src/main/drivers/pi-driver'
import { piHostSupervisor } from '../../../src/main/agents/pi-host-runtime'
import {
  PI_STATUS_EXTENSION_KEY,
  PI_STATUS_IDLE,
  PI_STATUS_WORKING
} from '../../../src/main/drivers/pi-status-extension'
import { CIO_BACKGROUND_SHELL_STATUS_KEY } from '../../../src/lib/core-tools'
import type {
  CliLineParseContext,
  PersistentCliSession
} from '../../../src/main/drivers/persistent-cli-driver'
import type { SessionAgentEvent } from '../../../src/lib/types'
import { piCoreToolsExtensionPath } from '../../../src/main/drivers/pi/pi-extension-paths'

const rpcMock = vi.hoisted(() => {
  const clients: Array<{
    newSession: ReturnType<typeof vi.fn>
    prompt: ReturnType<typeof vi.fn>
    steer: ReturnType<typeof vi.fn>
    followUp: ReturnType<typeof vi.fn>
    abort: ReturnType<typeof vi.fn>
    setModel: ReturnType<typeof vi.fn>
    setThinkingLevel: ReturnType<typeof vi.fn>
    getAvailableModels: ReturnType<typeof vi.fn>
    getState: ReturnType<typeof vi.fn>
    getSessionStats: ReturnType<typeof vi.fn>
    getCommands: ReturnType<typeof vi.fn>
    compact: ReturnType<typeof vi.fn>
    setAutoRetry: ReturnType<typeof vi.fn>
    setAutoCompaction: ReturnType<typeof vi.fn>
    respondToExtensionUiRequest: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
    /**
     * The real client exposes the harness child it spawned, which the driver
     * reads to register the harness root with the app's process tracker. A
     * positive pid keeps that registration on its synchronous path.
     */
    process: ChildProcess
    onEvent: (record: Record<string, unknown>) => void
    onUiRequest: (record: Record<string, unknown>) => void
    emitUi: (record: Record<string, unknown>) => void
    emitStatus: (record: Record<string, unknown>) => void
    emit: (record: Record<string, unknown>) => void
  }> = []
  return {
    clients,
    PiRpcClient: class PiRpcClientMock {
      newSession: ReturnType<typeof vi.fn>
      prompt: ReturnType<typeof vi.fn>
      steer: ReturnType<typeof vi.fn>
      followUp: ReturnType<typeof vi.fn>
      abort: ReturnType<typeof vi.fn>
      setModel: ReturnType<typeof vi.fn>
      setThinkingLevel: ReturnType<typeof vi.fn>
      getAvailableModels: ReturnType<typeof vi.fn>
      getState: ReturnType<typeof vi.fn>
      getSessionStats: ReturnType<typeof vi.fn>
      getCommands: ReturnType<typeof vi.fn>
      compact: ReturnType<typeof vi.fn>
      setAutoRetry: ReturnType<typeof vi.fn>
      setAutoCompaction: ReturnType<typeof vi.fn>
      respondToExtensionUiRequest: ReturnType<typeof vi.fn>
      dispose: ReturnType<typeof vi.fn>
      process: ChildProcess
      /** The real client answers whether its child is still alive; this double is. */
      running: boolean
      constructor(options: {
        onEvent?: (record: Record<string, unknown>) => void
        onUiRequest?: (record: Record<string, unknown>) => void
        onExtensionStatus?: (record: Record<string, unknown>) => void
      }) {
        this.newSession = vi.fn(async () => {
          this.onExtensionStatus({
            statusKey: 'codeinoven-compaction',
            statusText: JSON.stringify({ type: 'ready' })
          })
        })
        this.prompt = vi.fn(async () => undefined)
        this.steer = vi.fn(async () => undefined)
        this.followUp = vi.fn(async () => undefined)
        this.abort = vi.fn(async () => undefined)
        this.setModel = vi.fn(async () => undefined)
        this.setThinkingLevel = vi.fn(async () => undefined)
        this.getAvailableModels = vi.fn(async () => ({ models: [] }))
        this.getState = vi.fn(async () => ({
          sessionId: 'native-1',
          model: null,
          thinkingLevel: 'medium'
        }))
        this.getSessionStats = vi.fn(async () => ({
          tokens: { input: 20, output: 5, total: 25 },
          cost: 0.001,
          contextUsage: { tokens: 25, contextWindow: 128000, percent: 0.02 }
        }))
        this.getCommands = vi.fn(async () => ({
          commands: [
            { name: 'session-name', description: 'Set session name', source: 'extension' },
            { name: 'skill:docs', description: 'Docs skill', source: 'skill' }
          ]
        }))
        this.compact = vi.fn(async () => undefined)
        this.setAutoRetry = vi.fn(async () => undefined)
        this.setAutoCompaction = vi.fn(async () => undefined)
        this.respondToExtensionUiRequest = vi.fn()
        this.dispose = vi.fn()
        this.running = true
        this.process = {
          pid: 4242,
          once: vi.fn()
        } as unknown as ChildProcess
        this.onEvent = options.onEvent ?? (() => undefined)
        this.onUiRequest = options.onUiRequest ?? (() => undefined)
        this.onExtensionStatus = options.onExtensionStatus ?? (() => undefined)
        clients.push(this)
      }
      onEvent: (record: Record<string, unknown>) => void
      onUiRequest: (record: Record<string, unknown>) => void
      onExtensionStatus: (record: Record<string, unknown>) => void
      emit(record: Record<string, unknown>): void {
        this.onEvent(record)
      }
      emitUi(record: Record<string, unknown>): void {
        this.onUiRequest(record)
      }
      emitStatus(record: Record<string, unknown>): void {
        this.onExtensionStatus(record)
      }
    },
    resolvePiExecutable: vi.fn(async () => 'pi'),
    get client() {
      return clients[0]
    }
  }
})

vi.mock('../../../src/main/drivers/pi-rpc-client', () => ({
  PiRpcClient: rpcMock.PiRpcClient,
  resolvePiExecutable: rpcMock.resolvePiExecutable
}))

// The connected-provider filter reads the real user-level pi credential and
// native-provider stores, which are non-hermetic inputs. Stub both so the
// connected set cannot be determined and catalogs stay unfiltered   the
// documented behavior for unreliable reads.
vi.mock('../../../src/main/providers/pi-auth-config', async () => {
  const actual = await vi.importActual<typeof import('../../../src/main/providers/pi-auth-config')>(
    '../../../src/main/providers/pi-auth-config'
  )
  return {
    ...actual,
    piAuthFileIo: {
      read: vi.fn(async () => null),
      write: vi.fn(async () => undefined)
    }
  }
})

vi.mock('../../../src/main/agents/native-provider-config-service', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/main/agents/native-provider-config-service')
  >('../../../src/main/agents/native-provider-config-service')
  return {
    ...actual,
    piNativeProviderIds: vi.fn(async () => null)
  }
})

vi.mock('../../../src/main/drivers/harness-runtime', async () => {
  const actual = await vi.importActual<typeof import('../../../src/main/drivers/harness-runtime')>(
    '../../../src/main/drivers/harness-runtime'
  )
  return {
    ...actual,
    resolveHarnessRuntime: vi.fn(async () => ({
      command: 'pi',
      executable: 'pi',
      resolvedPath: '/usr/local/bin/pi',
      target: { kind: 'native' }
    })),
    prepareHarnessInvocation: vi.fn(async () => ({
      command: 'pi',
      args: [],
      env: {},
      shell: false,
      runtime: {
        command: 'pi',
        executable: 'pi',
        resolvedPath: '/usr/local/bin/pi',
        target: { kind: 'native' }
      }
    })),
    runHarnessCommand: actual.runHarnessCommand
  }
})

const roots: string[] = []
afterEach(async () => {
  rpcMock.clients.splice(0)
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function storage(): Promise<StorageEngine> {
  const scratch = join(process.cwd(), '.cio', 'tmp')
  await mkdir(scratch, { recursive: true })
  const root = await mkdtemp(join(scratch, 'pi-driver-'))
  roots.push(root)
  const value = new StorageEngine(root)
  await value.initialize()
  return value
}

function projectPath(): string {
  const root = roots[0]
  if (!root) throw new Error('Pi driver fixture must initialize storage first')
  return root
}

const settings = {
  harnessId: 'pi',
  providerId: 'lmstudio',
  modelId: 'qwen/qwen3.5-9b',
  thinkingLevel: 'medium' as const,
  permissionLevel: 'auto_review' as const
}

function sessionContext(
  sessionId: string,
  messages: PersistentCliSession['messages'] = []
): CliLineParseContext {
  const now = Date.now()
  return {
    session: {
      id: sessionId,
      title: 'Pi',
      projectPathHash: 'x',
      messages,
      createdAt: now,
      updatedAt: now
    },
    sessionId
  }
}

describe('PiDriver', () => {
  it('spawns one RPC client per session and drives a prompt turn', async () => {
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })

    expect(rpcMock.clients.length).toBeGreaterThan(0)
    const client = rpcMock.clients[0]
    expect(client).toBeDefined()
    expect(client.newSession).toHaveBeenCalled()
    expect(client.setModel).toHaveBeenCalledWith('lmstudio', 'qwen/qwen3.5-9b')
    expect(client.setThinkingLevel).toHaveBeenCalledWith('medium')
    expect(client.prompt).toHaveBeenCalledWith('go', [], 'steer')
  })

  it('skips re-sending set_model/set_thinking_level when nothing changed since the last turn', async () => {
    // Regression: pi's own interactive mode only calls set_model/
    // set_thinking_level when the user actually changes them, never before
    // every prompt. Re-sending both unconditionally added two blocking RPC
    // round-trips with no progress signal, leaving follow-up turns stuck on
    // a bare spinner. The steer path (session.activeTurns already set,
    // hit by this second call since no turn-end event was emitted) must
    // stay a no-op for unchanged settings too.
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.clients[0]
    expect(client.setModel).toHaveBeenCalledTimes(1)
    expect(client.setThinkingLevel).toHaveBeenCalledTimes(1)

    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'again', attachments: [] })
    expect(client.setModel).toHaveBeenCalledTimes(1)
    expect(client.setThinkingLevel).toHaveBeenCalledTimes(1)

    await driver.sendPrompt(projectPath(), {
      sessionId,
      settings: { ...settings, thinkingLevel: 'high' },
      text: 'raise thinking',
      attachments: []
    })
    expect(client.setModel).toHaveBeenCalledTimes(1)
    expect(client.setThinkingLevel).toHaveBeenCalledTimes(2)
    expect(client.setThinkingLevel).toHaveBeenLastCalledWith('high')

    await driver.sendPrompt(projectPath(), {
      sessionId,
      settings: { ...settings, modelId: 'qwen/qwen3.5-32b', thinkingLevel: 'high' },
      text: 'switch model',
      attachments: []
    })
    expect(client.setModel).toHaveBeenCalledTimes(2)
    expect(client.setModel).toHaveBeenLastCalledWith('lmstudio', 'qwen/qwen3.5-32b')
    expect(client.setThinkingLevel).toHaveBeenCalledTimes(2)
  })

  it('publishes the system prompt through the core-tools handoff file instead of the turn text', async () => {
    const storageEngine = await storage()
    const driver = new PiDriver(storageEngine)
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), {
      sessionId,
      settings,
      text: 'inspect',
      attachments: [],
      readOnly: true,
      systemPrompt: 'Be surgical.'
    })
    const client = rpcMock.clients[0]
    expect(client).toBeDefined()
    const [promptText] = client.prompt.mock.calls[0] as [string, undefined]
    // The system prompt must not be duplicated into the user turn's text
    // it is delivered as a real system-role field via the core-tools
    // extension's before_agent_start hook, which reads the handoff file
    // below. Re-sending it in every turn's text made models mistake the
    // repeated block for injected/duplicated content.
    expect(promptText).not.toContain('Be surgical.')
    expect(promptText).toContain('inspect')

    const handoff = await storageEngine.readRaw(
      `runtime/cio-core-tools/${sessionId}/system-prompt.txt`
    )
    expect(handoff).toBe('Be surgical.')
  })

  it('surfaces a permanently failed run from agent_settled', () => {
    const context = sessionContext('s-1', [
      {
        id: 'assistant-1',
        role: 'assistant',
        parts: [{ type: 'text', id: 'assistant-1:text', messageID: 'assistant-1', text: '' }],
        createdAt: Date.now(),
        harnessId: 'pi',
        error: 'rate limit exceeded'
      }
    ])
    const state = { assistantMessageId: null, turnIndex: 1 }
    const result = mapPiRecord({ type: 'agent_settled' }, context, state)
    expect(result?.events).toContainEqual(
      expect.objectContaining({
        type: 'session.status',
        status: expect.objectContaining({ state: 'error' })
      })
    )
    const issue = result?.events?.find((event) => event.type === 'session.status')?.status
    expect(issue && issue.state === 'error' ? issue.issue?.message : undefined).toBe(
      'rate limit exceeded'
    )
    expect(mapPiRecord({ type: 'agent_settled', aborted: true }, context, state)?.events).toEqual(
      []
    )
  })

  it('keeps an exhausted overloaded 429 retryable without a reset time', () => {
    // The OpenCode Go failure of 2026-11-05: a transient upstream 429 that must
    // never be read as an account window. Pi reports it once its own retries are
    // exhausted, and the engine needs the short-backoff verdict from here.
    const error =
      '429: {"type":"server_error","message":"Upstream request failed: [overloaded], retry shortly"}'
    const context = sessionContext('s-1', [
      {
        id: 'assistant-1',
        role: 'assistant',
        parts: [{ type: 'text', id: 'assistant-1:text', messageID: 'assistant-1', text: '' }],
        createdAt: Date.now(),
        harnessId: 'pi',
        error
      }
    ])
    const result = mapPiRecord({ type: 'agent_settled' }, context, {
      assistantMessageId: null,
      turnIndex: 1
    })
    const status = result?.events?.find((event) => event.type === 'session.status')?.status
    const issue = status?.state === 'error' ? status.issue : undefined
    expect(issue?.kind).toBe('provider_unavailable')
    expect(issue?.retryable).toBe(true)
    expect(issue?.retryAt).toBeUndefined()
  })

  it('keeps an overloaded auto_retry_end failure retryable without a reset time', () => {
    const error =
      'Error from provider (Console Go): Upstream request failed: [overloaded], retry shortly'
    const state = { assistantMessageId: null, turnIndex: 1 }
    const result = mapPiRecord(
      { type: 'auto_retry_end', success: false, attempt: 3, finalError: error },
      sessionContext('s-1'),
      state
    )
    const status = result?.events?.find((event) => event.type === 'session.status')?.status
    const issue = status?.state === 'error' ? status.issue : undefined
    expect(issue?.kind).toBe('provider_unavailable')
    expect(issue?.retryable).toBe(true)
    expect(issue?.retryAt).toBeUndefined()
  })

  it('stays silent on oversized agent_settled errors while recovery claims them', async () => {
    const context = sessionContext('s-1', [
      {
        id: 'assistant-1',
        role: 'assistant',
        parts: [{ type: 'text', id: 'assistant-1:text', messageID: 'assistant-1', text: '' }],
        createdAt: Date.now(),
        harnessId: 'pi',
        error:
          'Error from provider (Console Go): Upstream request failed: [invalid_request_error] Request body exceeds the 4.5 MiB limit.'
      }
    ])
    const state = { assistantMessageId: null, turnIndex: 1 }
    const result = mapPiRecord({ type: 'agent_settled' }, context, state)
    expect(result?.events ?? []).toHaveLength(0)
  })

  it('stays silent on oversized auto_retry_end failures while recovery claims them', () => {
    const state = { assistantMessageId: null, turnIndex: 1 }
    const result = mapPiRecord(
      {
        type: 'auto_retry_end',
        success: false,
        attempt: 2,
        finalError:
          'Error from provider (Console Go): Upstream request failed: [invalid_request_error] Request body exceeds the 4.5 MiB limit.'
      },
      sessionContext('s-1'),
      state
    )
    expect(result?.events ?? []).toHaveLength(0)
  })

  it('is neutral to agent_end while an auto-retry may still follow', () => {
    const state = { assistantMessageId: null, turnIndex: 1 }
    const result = mapPiRecord(
      {
        type: 'agent_end',
        willRetry: true,
        messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'overloaded' }]
      },
      sessionContext('s-1'),
      state
    )
    expect(result?.events ?? []).toHaveLength(0)
  })

  it('claims an oversized-request failure as a compact-and-continue recovery', async () => {
    const driver = new PiDriver(await storage())
    const events: SessionAgentEvent[] = []
    driver.onEvent((event) => events.push(event as SessionAgentEvent))
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    const oversizedError =
      'Error from provider (Console Go): Upstream request failed: [invalid_request_error] Request body exceeds the 4.5 MiB limit.'
    client.emit({
      type: 'turn_end',
      message: {
        id: 'assistant-1',
        role: 'assistant',
        stopReason: 'error',
        errorMessage: oversizedError
      }
    })
    client.emit({ type: 'agent_settled' })
    await vi.waitFor(() => {
      expect(client.compact).toHaveBeenCalled()
      expect(client.prompt).toHaveBeenCalledWith('Continue.')
    })
    // The driver claims the failure: no session.error reaches the engine.
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'session.error', sessionId }))
  })

  it('arms oversized-recovery stripping during recovery and disarms on success', async () => {
    const engine = await storage()
    const driver = new PiDriver(engine)
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    const oversizedError =
      'Error from provider (Console Go): Upstream request failed: [invalid_request_error] Request body exceeds the 4.5 MiB limit.'
    client.emit({
      type: 'turn_end',
      message: {
        id: 'assistant-1',
        role: 'assistant',
        stopReason: 'error',
        errorMessage: oversizedError
      }
    })
    client.emit({ type: 'agent_settled' })
    const flagPath = join('runtime', 'cio-core-tools', sessionId, 'oversized-recovery.json')
    await vi.waitFor(async () => {
      const flag = JSON.parse(String(await engine.readRaw(flagPath))) as { armed: boolean }
      expect(flag.armed).toBe(true)
    })
    // A successful provider completion stands the stripping back down.
    client.emit({
      type: 'turn_end',
      message: {
        id: 'assistant-2',
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'done' }]
      }
    })
    client.emit({ type: 'agent_settled' })
    await vi.waitFor(async () => {
      const flag = JSON.parse(String(await engine.readRaw(flagPath))) as { armed: boolean }
      expect(flag.armed).toBe(false)
    })
  })

  it('embeds the oversized-recovery flag path in the composed extension module', async () => {
    const source = await storage()
    const driver = new PiDriver(source)
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const moduleSource = String(await source.readRaw(piCoreToolsExtensionPath()))
    expect(moduleSource).toContain("pi.on('context'")
    expect(moduleSource).toContain('CIO_OVERSIZED_FLAG_PATH')
  })

  it('surfaces the failure after the oversized-recovery cap is exhausted', async () => {
    const driver = new PiDriver(await storage())
    const events: SessionAgentEvent[] = []
    driver.onEvent((event) => events.push(event as SessionAgentEvent))
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    const oversizedError =
      'Error from provider (Console Go): Upstream request failed: [invalid_request_error] Request body exceeds the 4.5 MiB limit.'
    for (let attempt = 0; attempt < 4; attempt += 1) {
      client.emit({
        type: 'turn_end',
        message: {
          id: `assistant-${attempt}`,
          role: 'assistant',
          stopReason: 'error',
          errorMessage: oversizedError
        }
      })
      client.emit({ type: 'agent_settled' })
      if (attempt < 3) {
        await vi.waitFor(() => {
          expect(client.compact).toHaveBeenCalledTimes(attempt + 1)
        })
      }
    }
    expect(client.compact).toHaveBeenCalledTimes(3)
    // The cap-exhausted failure is surfaced synchronously, but the previous
    // recovery's continuation prompt is issued only after its compaction
    // settles and the oversized-recovery flag write completes, so poll for it
    // instead of asserting synchronously (racy on slow CI file I/O).
    await vi.waitFor(() => {
      expect(client.prompt).toHaveBeenCalledTimes(4)
    })
    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'message.completed',
          sessionId,
          error: oversizedError
        })
      )
    })
  })

  it('falls back to the bundled catalog when model discovery is empty', async () => {
    const driver = new PiDriver(await storage())
    const catalogs = await driver.listProviders(projectPath())
    expect(catalogs.length).toBeGreaterThan(0)
    expect(catalogs[0]?.harnessId).toBe('pi')
  })

  it('discovers slash commands and skills from a disposable session', async () => {
    const driver = new PiDriver(await storage())
    await driver.createSession(projectPath(), 'Pi')
    const commands = await driver.listCommands(projectPath())
    expect(commands).toEqual([
      { name: 'session-name', description: 'Set session name' },
      { name: 'skill:docs', description: 'Docs skill', source: 'skill' }
    ])
  })

  it('emits a working session status from the status extension record', async () => {
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    const events: Array<{ type: string; status?: { state: string } }> = []
    driver.onEvent((event) => events.push(event as { type: string; status?: { state: string } }))
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    expect(client).toBeDefined()
    client.emitStatus({
      type: 'extension_ui_request',
      id: 'ui-1',
      method: 'setStatus',
      statusKey: PI_STATUS_EXTENSION_KEY,
      statusText: PI_STATUS_WORKING
    })
    const status = events.find((event) => event.type === 'session.status')
    expect(status?.status?.state).toBe('working')
  })

  it('emits an idle session status from the status extension record', async () => {
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    const events: Array<{ type: string; status?: { state: string } }> = []
    driver.onEvent((event) => events.push(event as { type: string; status?: { state: string } }))
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    expect(client).toBeDefined()
    client.emitStatus({
      type: 'extension_ui_request',
      id: 'ui-2',
      method: 'setStatus',
      statusKey: PI_STATUS_EXTENSION_KEY,
      statusText: PI_STATUS_IDLE
    })
    const status = events.find((event) => event.type === 'session.status')
    expect(status?.status?.state).toBe('idle')
  })

  it('only emits a terminal idle after it releases the held turn', async () => {
    // The engine drops any idle that arrives while the driver still registers
    // the turn, so a terminal idle swallowed there would end the turn nowhere.
    // This locks the ordering: the status extension may report idle while the
    // turn is held (an intermediate settle the driver will resume), but the
    // driver's own `session.idle` is emitted only after it cleared the
    // registration, so the guard can never swallow a turn's real end.
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    const idles: Array<{ type: string; holdsTurn: boolean }> = []
    let resolveSettled: (() => void) | null = null
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve
    })
    driver.onEvent((event) => {
      const isIdle =
        event.type === 'session.idle' ||
        (event.type === 'session.status' && event.status.state === 'idle')
      if (!isIdle) return
      idles.push({ type: event.type, holdsTurn: driver.hasActiveTurn(sessionId) })
      if (event.type === 'session.idle') resolveSettled?.()
    })
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    expect(client).toBeDefined()
    expect(driver.hasActiveTurn(sessionId)).toBe(true)
    // The status extension reports idle mid-turn; the driver still holds the
    // turn, so the emitted idle is the intermediate one the engine ignores.
    client.emitStatus({
      type: 'extension_ui_request',
      id: 'ui-idle-mid-turn',
      method: 'setStatus',
      statusKey: PI_STATUS_EXTENSION_KEY,
      statusText: PI_STATUS_IDLE
    })
    expect(idles).toEqual([{ type: 'session.status', holdsTurn: true }])
    // The driver's terminal idle comes from `finishTurn`, after it cleared the
    // registration, so `hasActiveTurn` is already false when it is emitted.
    client.emit({ type: 'agent_settled' })
    await settled
    expect(idles).toEqual([
      { type: 'session.status', holdsTurn: true },
      { type: 'session.idle', holdsTurn: false }
    ])
  })

  it('reports a turn starting and settling to the host, so its row counts work', async () => {
    // The task manager's host row counts threads that are working, not sessions
    // it keeps warm for an instant follow-up. The driver owns what a turn is, so
    // it is the one that has to say when one starts and when one settles.
    const note = vi.spyOn(piHostSupervisor(), 'noteSessionBusy')
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    expect(note).toHaveBeenCalledWith(sessionId, true)

    const client = rpcMock.client
    expect(client).toBeDefined()
    client.emit({ type: 'agent_settled' })
    await vi.waitFor(() => expect(note).toHaveBeenCalledWith(sessionId, false))
    note.mockRestore()
  })

  it('answers idle when the session has no live client, even if the registration survived', async () => {
    // The registration is cleared by pi's own settle hook, so a process that
    // died before that hook ran left the session looking mid-turn forever: the
    // engine parked every idle, and after its bounded re-checks it dropped the
    // signal, stranding the turn with a queued message behind it.
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    expect(driver.hasActiveTurn(sessionId)).toBe(true)

    // The process goes away without settling: dropping the mock's client list
    // is exactly that state, and the registration is left behind by the missing
    // settle hook. `abort` then finds no live client and clears it.
    rpcMock.clients.splice(0)
    await driver.abort(projectPath(), sessionId)
    expect(driver.hasActiveTurn(sessionId)).toBe(false)
    // And the stale registration is gone, so the next read agrees.
    expect(driver.hasActiveTurn(sessionId)).toBe(false)
  })

  it('ignores status records from foreign extension keys', async () => {
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    const events: Array<{ type: string; status?: { state: string } }> = []
    driver.onEvent((event) => events.push(event as { type: string; status?: { state: string } }))
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    expect(client).toBeDefined()
    client.emitStatus({
      type: 'extension_ui_request',
      id: 'ui-3',
      method: 'setStatus',
      statusKey: 'user-extension',
      statusText: PI_STATUS_WORKING
    })
    client.emitStatus({
      type: 'extension_ui_request',
      id: 'ui-4',
      method: 'setStatus',
      statusKey: PI_STATUS_EXTENSION_KEY,
      statusText: 'user status text'
    })
    expect(events.find((event) => event.type === 'session.status')).toBeUndefined()
  })

  it('finalizes a running turn when agent_settled arrives after streaming', async () => {
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    const events: string[] = []
    const ready = new Promise<void>((resolve) => {
      driver.onEvent((event) => {
        events.push(event.type)
        if (event.type === 'session.idle') resolve()
      })
    })
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    expect(client).toBeDefined()
    client.emit({
      type: 'message_start',
      message: { role: 'assistant', content: [], timestamp: Date.now() }
    })
    client.emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        timestamp: Date.now()
      }
    })
    client.emit({
      type: 'turn_end',
      message: { role: 'assistant', content: [], usage: { input: 10, output: 5 } },
      toolResults: []
    })
    client.emit({ type: 'agent_end', willRetry: false, messages: [] })
    client.emit({ type: 'agent_settled' })
    await ready
    expect(events).toContain('session.idle')
    expect(rpcMock.client.getSessionStats).toHaveBeenCalled()
  })

  it('maps cio_spawn_agent tool calls into subagent activity parts', () => {
    const context = sessionContext('s-1')
    const state = { assistantMessageId: null, turnIndex: 1 }
    const result = mapPiRecord(
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Spawning a cleanup worker.' },
            {
              type: 'toolCall',
              id: 'call-spawn-1',
              name: 'cio_spawn_agent',
              arguments: {
                purpose: 'cleanup',
                instructions: 'Run lint and format.',
                background: true
              }
            }
          ],
          timestamp: Date.now()
        }
      },
      context,
      state
    )
    const part = result?.events?.find(
      (event): event is Extract<SessionAgentEvent, { type: 'message.part.updated' }> =>
        event.type === 'message.part.updated' && event.part.type === 'subagent'
    )?.part
    expect(part).toMatchObject({
      type: 'subagent',
      id: 'pi-subagent-call-spawn-1',
      callID: 'call-spawn-1',
      activity: {
        status: 'pending',
        agent: 'cleanup',
        prompt: 'Run lint and format.',
        background: true
      }
    })
  })

  it('tracks sub-agent progress and results through execution events', () => {
    const context = sessionContext('s-1')
    const state = { assistantMessageId: null, turnIndex: 1 }
    // The assistant message carrying the spawn call must exist first.
    mapPiRecord(
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'call-spawn-2',
              name: 'cio_spawn_agent',
              arguments: { purpose: 'tests', instructions: 'Run baseline tests.' }
            }
          ],
          timestamp: Date.now()
        }
      },
      context,
      state
    )
    const start = mapPiRecord(
      {
        type: 'tool_execution_start',
        toolCallId: 'call-spawn-2',
        toolName: 'cio_spawn_agent',
        args: { purpose: 'tests', instructions: 'Run baseline tests.' }
      },
      context,
      state
    )
    expect(start?.events?.[0]).toMatchObject({
      type: 'message.part.updated',
      part: { type: 'subagent', activity: { status: 'running' } }
    })

    const markerPayload = {
      agentId: 'cio-subagent-1',
      purpose: 'tests',
      childSessionId: 'native-child-1',
      status: 'running',
      model: 'lmstudio/qwen3.5-9b',
      thinkingLevel: 'medium',
      output: 'Running vitest…'
    }
    const update = mapPiRecord(
      {
        type: 'tool_execution_update',
        toolCallId: 'call-spawn-2',
        toolName: 'cio_spawn_agent',
        args: {},
        partialResult: {
          content: [{ type: 'text', text: `cio-subagent:${JSON.stringify(markerPayload)}` }]
        }
      },
      context,
      state
    )
    const updatedPart =
      update?.events?.[0]?.type === 'message.part.updated' ? update.events[0].part : undefined
    expect(updatedPart).toMatchObject({
      type: 'subagent',
      activity: {
        status: 'running',
        childSessionId: 'native-child-1',
        modelId: 'lmstudio/qwen3.5-9b',
        output: 'Running vitest…'
      }
    })

    const end = mapPiRecord(
      {
        type: 'tool_execution_end',
        toolCallId: 'call-spawn-2',
        toolName: 'cio_spawn_agent',
        isError: false,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ...markerPayload,
                status: 'completed',
                output: 'All 10 tests passed.'
              })
            }
          ]
        }
      },
      context,
      state
    )
    const endPart =
      end?.events?.[0]?.type === 'message.part.updated' ? end.events[0].part : undefined
    expect(endPart).toMatchObject({
      type: 'subagent',
      activity: {
        status: 'completed',
        childSessionId: 'native-child-1',
        output: 'All 10 tests passed.'
      }
    })
    expect(endPart?.type === 'subagent' ? endPart.activity.time?.end : undefined).toBeDefined()
  })

  it('never revives a settled sub-agent from a late tool-execution update', () => {
    // Regression: a background spawn's execute resolves before the worker does,
    // so pi can flush one last tool-execution update after the call's result
    // already reported the failure. That update carries no structured payload
    // and only restated `running`, which put the card back to "Working" for a
    // worker that had failed for good.
    const terminal = {
      type: 'subagent' as const,
      id: 'pi-subagent-call-spawn-3',
      messageID: 'assistant-1',
      callID: 'call-spawn-3',
      activity: {
        status: 'error' as const,
        agent: 'Port the money section',
        description: 'Port the money section',
        background: true,
        childSessionId: 'native-child-3',
        error: 'No API key found for anthropic.',
        time: { start: 10, end: 20 }
      }
    }
    const context = sessionContext('s-1', [
      {
        id: 'assistant-1',
        role: 'assistant',
        parts: [terminal],
        createdAt: Date.now(),
        harnessId: 'pi'
      }
    ])
    const state = { assistantMessageId: 'assistant-1', turnIndex: 1 }
    const result = mapPiRecord(
      {
        type: 'tool_execution_update',
        toolCallId: 'call-spawn-3',
        toolName: 'cio_spawn_agent',
        args: {},
        partialResult: { content: [{ type: 'text', text: 'No API key found for anthropic.' }] }
      },
      context,
      state
    )
    const part =
      result?.events?.[0]?.type === 'message.part.updated' ? result.events[0].part : undefined
    expect(part?.type).toBe('subagent')
    if (part?.type !== 'subagent') return
    expect(part.activity.status).toBe('error')
    expect(part.activity.time).toEqual({ start: 10, end: 20 })
    expect(part.activity.error).toBe('No API key found for anthropic.')
  })

  it('maps and answers the canonical Pi question envelope', async () => {
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    const events: unknown[] = []
    driver.onEvent((event) => events.push(event))
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    expect(client).toBeDefined()
    client.emitUi({
      type: 'extension_ui_request',
      id: 'ui-q1',
      method: 'select',
      title: `cio-question:${JSON.stringify({
        questions: [
          {
            header: 'Next step',
            question: 'Want me to implement the fix for the silent brainstorm refresh failure?',
            options: [
              {
                label: 'Fix both (Recommended)',
                description: 'Repair the refresh and preserve structured question choices.'
              },
              {
                label: 'No fix',
                description: 'Leave the current behavior unchanged.'
              }
            ]
          }
        ]
      })}`,
      options: ['Fix both (Recommended)', 'No fix']
    })
    const asked = events.find((event) => (event as { type: string }).type === 'question.asked') as
      | {
          requestId: string
          questions: Array<{
            header?: string
            prompt: string
            richOptions?: Array<{ label: string; description?: string; recommended?: boolean }>
          }>
        }
      | undefined
    expect(asked?.questions?.[0]).toMatchObject({
      header: 'Next step',
      prompt: 'Want me to implement the fix for the silent brainstorm refresh failure?',
      richOptions: [
        {
          label: 'Fix both (Recommended)',
          description: 'Repair the refresh and preserve structured question choices.',
          recommended: true
        },
        {
          label: 'No fix',
          description: 'Leave the current behavior unchanged.'
        }
      ]
    })
    expect(asked?.questions?.[0]?.prompt.startsWith('Next step')).toBe(false)
    if (!asked) throw new Error('Expected Pi to emit a question request')
    await driver.replyToQuestion(projectPath(), sessionId, asked.requestId, [
      ['Fix both (Recommended)']
    ])
    expect(client.respondToExtensionUiRequest).toHaveBeenCalledWith('ui-q1', {
      value: JSON.stringify([['Fix both (Recommended)']])
    })
  })

  it('turns Pi threshold status into a checkpoint request instead of compacting', async () => {
    const driver = new PiDriver(await storage())
    const events: SessionAgentEvent[] = []
    driver.onEvent((event) => events.push(event as SessionAgentEvent))
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    expect(client).toBeDefined()
    client.prompt.mockClear()

    client.emitStatus({
      type: 'extension_ui_request',
      method: 'setStatus',
      statusKey: 'codeinoven-compaction',
      statusText: JSON.stringify({ type: 'threshold', resume: true })
    })

    await vi.waitFor(() => {
      expect(events).toContainEqual({
        type: 'session.checkpoint_request',
        sessionId,
        reason: 'Session reached the context checkpoint line'
      })
    })
    expect(client.compact).not.toHaveBeenCalled()
    expect(client.prompt).not.toHaveBeenCalled()
    expect(client.dispose).not.toHaveBeenCalled()
    expect(events.some((event) => event.type === 'session.error')).toBe(false)
  }, 20_000)

  it('never invokes the Pi summarizer on repeated threshold statuses', async () => {
    const driver = new PiDriver(await storage())
    const events: SessionAgentEvent[] = []
    driver.onEvent((event) => events.push(event as SessionAgentEvent))
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    const client = rpcMock.client
    expect(client).toBeDefined()
    client.prompt.mockClear()

    const requestCheckpoint = (): void => {
      client.emitStatus({
        type: 'extension_ui_request',
        method: 'setStatus',
        statusKey: 'codeinoven-compaction',
        statusText: JSON.stringify({ type: 'threshold', resume: true })
      })
    }
    requestCheckpoint()
    requestCheckpoint()

    await vi.waitFor(() => {
      expect(
        events.filter(
          (event) => event.type === 'session.checkpoint_request' && event.sessionId === sessionId
        )
      ).toHaveLength(2)
    })
    expect(client.compact).not.toHaveBeenCalled()
    expect(events.some((event) => event.type === 'session.error')).toBe(false)
  }, 20_000)

  it('cannot trim history natively without a native transcript', async () => {
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    await driver.sendPrompt(projectPath(), { sessionId, settings, text: 'go', attachments: [] })
    // Nothing reported a native session id, so there is no transcript this
    // harness could edit: the engine has to fall back to discarding the session.
    expect(await driver.trimSessionHistory(projectPath(), sessionId, [])).toBe(false)
  })

  it('keeps sub-agent-done custom messages out of the transcript', () => {
    const context = sessionContext('s-1')
    const state = { assistantMessageId: null, turnIndex: 1 }
    const record = {
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'cio-subagent-done',
        content: 'Sub-agent done for task explore codebase (cio-subagent-1, status: completed).',
        display: false,
        timestamp: Date.now()
      }
    }
    const result = mapPiRecord(record, context, state)
    expect(result?.events ?? []).toEqual([])
    // And it must not be mistaken for a user message.
    expect(context.session.messages).toHaveLength(0)
  })

  it('tracks background shells and starts a wake turn for extension-initiated work', async () => {
    const driver = new PiDriver(await storage())
    const sessionId = await driver.createSession(projectPath(), 'Pi')
    const events: Array<{ type: string; status?: { state?: string } }> = []
    driver.onEvent((event) => events.push(event as { type: string; status?: { state?: string } }))
    await driver.sendPrompt(projectPath(), {
      sessionId,
      settings,
      text: 'go',
      attachments: []
    })
    const client = rpcMock.client
    expect(client).toBeDefined()
    client.emit({ type: 'agent_settled' })
    await vi.waitFor(() => expect(driver.hasActiveTurn(sessionId)).toBe(false))

    client.emitStatus({
      type: 'extension_ui_request',
      id: 'bg-status-1',
      method: 'setStatus',
      statusKey: CIO_BACKGROUND_SHELL_STATUS_KEY,
      statusText: JSON.stringify({
        shells: [
          {
            shellId: 'bg_1',
            pid: 4321,
            command: 'bun test',
            cwd: projectPath(),
            startedAt: Date.now()
          }
        ]
      })
    })
    expect(driver.backgroundWorkSessions()).toContain(sessionId)

    // A user Stop ends the background commands with the turn. The tracked
    // snapshot must be released even though no final empty status arrives from
    // the terminated session, or the update gate keeps counting this session
    // as active work forever.
    await driver.abort(projectPath(), sessionId)
    expect(driver.backgroundWorkSessions()).toEqual([])

    client.emitStatus({
      type: 'extension_ui_request',
      id: 'bg-wake',
      method: 'setStatus',
      statusKey: PI_STATUS_EXTENSION_KEY,
      statusText: PI_STATUS_WORKING
    })
    await vi.waitFor(() => {
      expect(events).toContainEqual({
        type: 'session.status',
        sessionId,
        status: { state: 'working' }
      })
    })
    expect(driver.hasActiveTurn(sessionId)).toBe(true)

    client.emitStatus({
      type: 'extension_ui_request',
      id: 'bg-status-2',
      method: 'setStatus',
      statusKey: CIO_BACKGROUND_SHELL_STATUS_KEY,
      statusText: JSON.stringify({ shells: [] })
    })
    expect(driver.backgroundWorkSessions()).toEqual([])
    client.emit({ type: 'agent_settled' })
    await vi.waitFor(() => expect(driver.hasActiveTurn(sessionId)).toBe(false))
  })
})
