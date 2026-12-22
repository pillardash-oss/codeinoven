import { mkdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { Type } from 'typebox'
import { afterEach, describe, expect, it } from 'vitest'
import { piCioCoreToolsExtension } from '../../../src/main/drivers/pi-cio-core-tools-extension'
import { PiBackgroundShells } from '../../../src/main/drivers/pi/pi-driver-background-shells'
import {
  CIO_BACKGROUND_SHELL_DONE_MESSAGE_TYPE,
  CIO_BACKGROUND_SHELL_STATUS_KEY
} from '../../../src/lib/core-tools'

const SCRATCH = resolve(import.meta.dirname, '../../../.cio/tmp/pi-background-shell-test')

type Handler = (event: unknown, ctx?: unknown) => unknown

interface StubTool {
  name: string
  parameters?: { properties?: Record<string, unknown> }
  execute: (...args: unknown[]) => Promise<{ content?: { text?: string }[]; details?: unknown }>
}

interface StubPi {
  handlers: Map<string, Handler[]>
  tools: Map<string, StubTool>
  statuses: { key: string; text: string | undefined }[]
  messages: {
    message: { customType?: string; content?: string; details?: unknown }
    options?: unknown
  }[]
}

function shellConfig(): { shell: string; args: string[] } {
  if (process.platform === 'win32') {
    return { shell: process.env['ComSpec'] ?? 'cmd.exe', args: ['/d', '/s', '/c'] }
  }
  return { shell: '/bin/sh', args: ['-c'] }
}

function loadExtension(
  hooks: {
    createAgentSessionServices?: () => Promise<unknown>
    createAgentSessionFromServices?: (options: Record<string, unknown>) => Promise<unknown>
    createAgentSession?: (options: Record<string, unknown>) => Promise<unknown>
  } = {}
): StubPi {
  mkdirSync(SCRATCH, { recursive: true })
  process.env.CIO_GATEWAY_HANDOFF_PATH = join(SCRATCH, 'session', 'gateway.json')
  process.env.CIO_SYSTEM_PROMPT_PATH = join(SCRATCH, 'session', 'system-prompt.txt')
  process.env.CIO_HISTORY_RECAP_PATH = join(SCRATCH, 'session', 'history-recap.txt')
  process.env.CIO_ALLOWED_TOOLS_PATH = join(SCRATCH, 'session', 'allowed-tools.json')
  process.env.CIO_READ_ONLY_PATH = join(SCRATCH, 'session', 'read-only.flag')
  process.env.CIO_OVERSIZED_FLAG_PATH = join(SCRATCH, 'session', 'oversized.json')
  process.env.CIO_STOP_FLAG_PATH = join(SCRATCH, 'session', 'stop.json')
  process.env.CIO_HANDOFF_WORKERS_PATH = join(SCRATCH, 'session', 'handoff-workers.json')
  process.env.CIO_LIVE_SUBAGENTS_PATH = join(SCRATCH, 'session', 'live-subagents.json')
  process.env.CIO_SUBAGENT_WATCH_PATH = join(SCRATCH, 'session', 'watched.json')
  process.env.CIO_COMPACTION_CONTEXT_PATH = join(SCRATCH, 'session', 'compaction.json')
  process.env.CIO_SESSION_CWD = SCRATCH
  process.env.CIO_QUESTION_CAP = '3'
  const source = piCioCoreToolsExtension({
    questionCap: 3,
    workerContractPrompt: 'worker contract'
  })
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  })
  const handlers = new Map<string, Handler[]>()
  const tools = new Map<string, StubTool>()
  const statuses: { key: string; text: string | undefined }[] = []
  const messages: StubPi['messages'] = []
  const definition = (name: string): StubTool => ({
    name,
    parameters: Type.Object({ command: Type.String(), timeout: Type.Optional(Type.Number()) }),
    async execute() {
      return { content: [{ type: 'text', text: 'foreground ' + name }] }
    }
  })
  const api = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    registerTool: (tool: StubTool) => {
      tools.set(tool.name, tool)
    },
    registerCommand: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    registerProvider: () => {},
    unregisterProvider: () => {},
    registerMcpServer: () => {},
    unregisterMcpServer: () => {},
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerEntryRenderer: () => {},
    registerToolRenderer: () => {},
    getActiveTools: () => ['bash'],
    getAllTools: () => [],
    getFlag: () => undefined,
    setActiveTools: () => {},
    getSettings: () => ({ shellPath: undefined, shellCommandPrefix: undefined }),
    getCommands: () => [],
    appendEntry: () => {},
    setSessionName: () => {},
    getSessionName: () => undefined,
    setLabel: () => {},
    sendMessage: (message: StubPi['messages'][number]['message'], options?: unknown) => {
      messages.push({ message, options })
    },
    sendUserMessage: () => {},
    events: { on: () => () => {}, emit: () => {} }
  }
  const module = { exports: {} as Record<string, unknown> }
  const realRequire = createRequire(import.meta.url)
  const stubRequire = (id: string): unknown => {
    if (id === '@earendil-works/pi-coding-agent') {
      return {
        createAgentSession: hooks.createAgentSession ?? definition,
        createAgentSessionFromServices: hooks.createAgentSessionFromServices ?? definition,
        createAgentSessionServices: hooks.createAgentSessionServices ?? definition,
        createEditToolDefinition: definition,
        createReadToolDefinition: definition,
        createWriteToolDefinition: definition,
        createBashToolDefinition: () => definition('bash'),
        createFindToolDefinition: () => definition('find'),
        createGrepToolDefinition: () => definition('grep'),
        createLsToolDefinition: () => definition('ls'),
        createPowerShellToolDefinition: () => definition('powershell'),
        getShellConfig: () => shellConfig(),
        getPowerShellConfig: () => shellConfig(),
        SHELL_COMMAND_ENV_VAR: 'PI_BASH_COMMAND',
        SessionManager: { create: definition },
        convertToLlm: definition,
        findCutPoint: definition,
        serializeConversation: definition
      }
    }
    return realRequire(id)
  }
  const factory = new Function('require', 'exports', 'module', outputText)
  factory(stubRequire, module.exports, module)
  const entry = (module.exports as { default?: (pi: unknown) => void }).default
  if (!entry) throw new Error('the generated extension exports no factory')
  entry(api)
  const context = {
    cwd: SCRATCH,
    ui: {
      setStatus: (key: string, text: string | undefined) => {
        statuses.push({ key, text })
      }
    },
    sessionManager: {
      getSessionId: () => 'background-shell-session',
      getSessionFile: () => undefined
    },
    model: { provider: 'test-provider', id: 'test-model' },
    thinkingLevel: 'low',
    isIdle: () => true
  }
  // session_start re-registers base tools with the action-summary field.
  for (const handler of handlers.get('session_start') ?? []) handler({}, context)
  return { handlers, tools, statuses, messages }
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
  }
  throw new Error('Timed out waiting for background shell event')
}

afterEach(() => {
  rmSync(SCRATCH, { recursive: true, force: true })
})

describe('Pi background shell extension', () => {
  it('runs a background command and wakes the session with its result', async () => {
    const stub = loadExtension()
    const bash = stub.tools.get('bash')
    expect(bash).toBeDefined()
    expect(bash?.parameters?.properties?.['background']).toBeDefined()
    const context = {
      cwd: SCRATCH,
      ui: {
        setStatus: (key: string, text: string | undefined) => {
          stub.statuses.push({ key, text })
        }
      },
      sessionManager: {
        getSessionId: () => 'background-shell-session',
        getSessionFile: () => undefined
      },
      model: { provider: 'test-provider', id: 'test-model' },
      thinkingLevel: 'low',
      isIdle: () => true
    }
    const started = await bash!.execute(
      'call-bg',
      { command: 'echo hello-background', background: true, timeout: 10 },
      undefined,
      undefined,
      context
    )
    const startedText = started.content?.[0]?.text ?? ''
    expect(startedText).toContain('shell ID: bg_')
    expect(startedText).toContain('Command running in the background')
    const runningSnapshot = stub.statuses
      .filter((entry) => entry.key === CIO_BACKGROUND_SHELL_STATUS_KEY)
      .map((entry) => JSON.parse(entry.text ?? '{}') as { shells?: { command?: string }[] })
      .find((snapshot) =>
        snapshot.shells?.some((shell) => shell.command === 'echo hello-background')
      )
    expect(runningSnapshot).toBeDefined()

    await waitFor(() => stub.messages.length > 0)
    const done = stub.messages[0]
    expect(done?.message.customType).toBe(CIO_BACKGROUND_SHELL_DONE_MESSAGE_TYPE)
    expect(done?.message.content).toContain('hello-background')
    expect(done?.message.content).toContain('exit code 0')
    expect((done?.options as { triggerTurn?: boolean })?.triggerTurn).toBe(true)
    const details = done?.message.details as { exitCode?: number; shellId?: string }
    expect(details.exitCode).toBe(0)
    const shellId = details.shellId
    expect(shellId).toMatch(/^bg_/)
    const cleared = stub.statuses
      .filter((entry) => entry.key === CIO_BACKGROUND_SHELL_STATUS_KEY)
      .map((entry) => JSON.parse(entry.text ?? '{}') as { shells?: unknown[] })
      .at(-1)
    expect(cleared?.shells).toEqual([])
  })

  it('leaves a normal foreground bash call untouched', async () => {
    const stub = loadExtension()
    const bash = stub.tools.get('bash')
    const result = await bash!.execute(
      'call-fg',
      { command: 'echo foreground' },
      undefined,
      undefined,
      { cwd: SCRATCH, ui: { setStatus: () => {} } }
    )
    expect(result.content?.[0]?.text).toBe('foreground bash')
    expect(stub.messages).toEqual([])
  })
})

describe('Pi worker background shells', () => {
  it('lets a worker run a background command and wakes the worker before reporting done', async () => {
    const workerPrompts: string[] = []
    let workerTools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }> = []
    const subscribers: Array<(event: unknown) => void> = []
    const workerSession = {
      sessionId: 'worker-session-1',
      sessionFile: join(SCRATCH, 'worker-session.jsonl'),
      modelRuntime: {},
      messages: [] as Array<Record<string, unknown>>,
      async prompt(text: string, options?: unknown) {
        workerPrompts.push(text)
        if (workerPrompts.length === 1) {
          const bash = workerTools.find((tool) => tool.name === 'bash')
          if (!bash) throw new Error('worker bash tool missing')
          await bash.execute(
            'worker-bg-1',
            { command: 'echo worker-bg-done', background: true },
            undefined,
            undefined,
            { cwd: SCRATCH, ui: { setStatus: () => {} } }
          )
          const message = {
            role: 'assistant',
            content: [{ type: 'text', text: 'started background work' }]
          }
          workerSession.messages.push(message)
          for (const notify of subscribers) notify({ type: 'message_end', message })
          return
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 20))
        const message = {
          role: 'assistant',
          content: [{ type: 'text', text: 'worker complete' }]
        }
        workerSession.messages.push(message)
        for (const notify of subscribers) notify({ type: 'message_end', message })
        void options
      },
      subscribe(handler: (event: unknown) => void) {
        subscribers.push(handler)
        return () => {}
      },
      async abort() {}
    }
    const stub = loadExtension({
      createAgentSessionServices: async () => ({
        resourceLoader: { getExtensions: () => ({ extensions: [] }) },
        modelRuntime: {}
      }),
      createAgentSessionFromServices: async (options: Record<string, unknown>) => {
        workerTools = options['customTools'] as typeof workerTools
        return { session: workerSession }
      }
    })
    const spawn = stub.tools.get('cio_spawn_agent')
    expect(spawn).toBeDefined()
    const parentContext = {
      cwd: SCRATCH,
      ui: { setStatus: () => {}, confirm: async () => true },
      sessionManager: { getSessionFile: () => undefined },
      model: { provider: 'test-provider', id: 'test-model' },
      modelRegistry: undefined,
      thinkingLevel: 'low'
    }
    const result = (await spawn!.execute(
      'spawn-1',
      {
        purpose: 'tests',
        instructions: 'Run a background command and report when done.'
      },
      undefined,
      undefined,
      parentContext
    )) as { content?: { text?: string }[] }
    const text = result.content?.[0]?.text ?? ''
    expect(text).toContain('worker complete')
    expect(workerPrompts).toHaveLength(2)
    expect(workerPrompts[1]).toContain('Background command finished')
    expect(workerPrompts[1]).toContain('worker-bg-done')
    const bash = workerTools.find((tool) => tool.name === 'bash') as
      { parameters?: { properties?: Record<string, unknown> } } | undefined
    expect(bash?.parameters?.properties?.['background']).toBeDefined()
  })
})

describe('PiBackgroundShells tracker', () => {
  it('maps status snapshots to watched process rows and clears them on settle', () => {
    const watched: { sessionId: string; pid: number; command: string; cwd: string }[] = []
    const unwatched: number[] = []
    const tracker = new PiBackgroundShells({
      projectPathOf: () => '/project',
      watchProcess: (sessionId, pid, command, cwd) => {
        watched.push({ sessionId, pid, command, cwd })
      },
      unwatchProcess: (pid) => unwatched.push(pid)
    })
    tracker.handleStatus(
      'session-1',
      JSON.stringify({
        shells: [
          { shellId: 'bg_1', pid: 4321, command: 'bun test', cwd: '/project', startedAt: 10 }
        ]
      })
    )
    expect(tracker.sessionsWithWork()).toEqual(['session-1'])
    expect(tracker.hasSession('session-1')).toBe(true)
    expect(watched).toEqual([
      { sessionId: 'session-1', pid: 4321, command: 'bun test', cwd: '/project' }
    ])
    tracker.handleStatus('session-1', JSON.stringify({ shells: [] }))
    expect(tracker.sessionsWithWork()).toEqual([])
    expect(tracker.hasSession('session-1')).toBe(false)
    expect(unwatched).toEqual([4321])
  })

  it('ignores malformed status snapshots', () => {
    const tracker = new PiBackgroundShells({
      projectPathOf: () => undefined,
      watchProcess: () => {},
      unwatchProcess: () => {}
    })
    tracker.handleStatus('session-1', 'not-json')
    tracker.handleStatus('session-1', JSON.stringify({ shells: 'nope' }))
    expect(tracker.sessionsWithWork()).toEqual([])
  })
})
