/**
 * The task-list guard, exercised against the generated core-tools extension.
 *
 * The guard lives inside the generated extension, so this test runs that
 * generated module the way pi does: transpile it, hand it a stub `pi`, and fire
 * the same hooks the runtime fires. It covers only the app-owned task card:
 * the commit is the prompt's job and the app no longer nudges for it, which is
 * exactly what the last case pins down.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'

import { piCioCoreToolsExtension } from '../../../src/main/drivers/pi-cio-core-tools-extension'

const SCRATCH = resolve(import.meta.dirname, '../../../.cio/tmp/task-reconcile-test')

type Handler = (event: unknown, ctx?: unknown) => unknown

interface StubPi {
  handlers: Map<string, Handler[]>
  tools: Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>
  messages: { customType?: string; content?: string }[]
}

/** The generated extension, loaded exactly as the runtime loads it. */
function loadExtension(cwd: string): StubPi {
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
  process.env.CIO_SESSION_CWD = cwd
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
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>()
  const messages: { customType?: string; content?: string }[] = []
  const api = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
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
    getActiveTools: () => [],
    getAllTools: () => [],
    getFlag: () => undefined,
    setActiveTools: () => {},
    getSettings: () => ({}),
    getCommands: () => [],
    appendEntry: () => {},
    setSessionName: () => {},
    getSessionName: () => undefined,
    setLabel: () => {},
    sendMessage: (message: { customType?: string; content?: string }) => {
      messages.push(message)
    },
    sendUserMessage: () => {},
    events: { on: () => () => {}, emit: () => {} }
  }
  const module = { exports: {} as Record<string, unknown> }
  const realRequire = createRequire(import.meta.url)
  // The generated module imports pi's own runtime, which is ESM-only and not
  // reachable from a CJS `require`. Only the tool definitions are real at
  // module scope, and this test never spawns a worker, so a stub is enough to
  // load the extension and fire its hooks.
  const stubRequire = (id: string): unknown => {
    if (id === '@earendil-works/pi-coding-agent') {
      const definition = () => ({ name: 'stub' })
      return {
        createAgentSession: definition,
        createAgentSessionFromServices: definition,
        createAgentSessionServices: definition,
        createEditToolDefinition: definition,
        createReadToolDefinition: definition,
        createWriteToolDefinition: definition,
        createBashToolDefinition: definition,
        createFindToolDefinition: definition,
        createGrepToolDefinition: definition,
        createLsToolDefinition: definition,
        createPowerShellToolDefinition: definition,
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
  return { handlers, tools, messages }
}

async function fire(
  stub: StubPi,
  event: string,
  payload: unknown,
  ctx?: unknown
): Promise<unknown[]> {
  const results: unknown[] = []
  for (const handler of stub.handlers.get(event) ?? []) {
    results.push(await handler(payload, ctx))
  }
  return results
}

async function startTurn(stub: StubPi): Promise<void> {
  await fire(stub, 'before_agent_start', { messageType: 'user', systemPrompt: '' })
}

async function publishTodos(stub: StubPi, todos: { content: string; status: string }[]) {
  const todoTool = stub.tools.get('cio_todo_write')
  if (!todoTool) throw new Error('the todo tool is missing')
  const result = (await todoTool.execute('call-todo', { todos })) as {
    content?: { text?: string }[]
  }
  return JSON.parse(result.content?.[0]?.text ?? '{}') as {
    todos?: { content: string; status: string }[]
    addedTask?: string
  }
}

const settleEvent = { outcome: 'completed', context: { canContinue: true } }

function settlePrompt(results: unknown[]): string {
  for (const result of results) {
    const entries = (result as { entries?: { content?: string }[] } | undefined)?.entries ?? []
    for (const entry of entries) {
      if (entry.content) return entry.content
    }
  }
  return ''
}

afterEach(() => {
  rmSync(SCRATCH, { recursive: true, force: true })
})

describe('task-list guard', () => {
  it('asks for a truthful list before a run settles on an unfinished one', async () => {
    const stub = loadExtension(SCRATCH)
    await startTurn(stub)
    await publishTodos(stub, [{ content: 'Write the file', status: 'in_progress' }])

    const results = await fire(stub, 'agent_before_settle', settleEvent)

    const prompt = settlePrompt(results)
    expect(prompt).toContain('Write the file')
    expect(results.some((result) => (result as { continue?: boolean }).continue === true)).toBe(
      true
    )
  })

  it('lets a run settle on a truthful list', async () => {
    const stub = loadExtension(SCRATCH)
    await startTurn(stub)
    await publishTodos(stub, [{ content: 'Write the file', status: 'completed' }])

    const results = await fire(stub, 'agent_before_settle', settleEvent)

    expect(settlePrompt(results)).toBe('')
  })

  it('hard-blocks a tool the session allowlist does not include', async () => {
    const stub = loadExtension(SCRATCH)
    const sessionDir = join(SCRATCH, 'session')
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(
      join(sessionDir, 'allowed-tools.json'),
      JSON.stringify(['read', 'find', 'grep', 'ls'])
    )
    let asked = false
    const results = await fire(
      stub,
      'tool_call',
      { toolName: 'bash', input: { command: 'find . -maxdepth 3' } },
      {
        cwd: SCRATCH,
        ui: {
          input: async () => {
            asked = true
            return 'allow'
          }
        }
      }
    )

    expect(asked).toBe(false)
    expect(results).toContainEqual(
      expect.objectContaining({
        block: true,
        reason: expect.stringContaining('not available in this session')
      })
    )
  })

  it('never adds a commit task of its own', async () => {
    const stub = loadExtension(SCRATCH)
    await startTurn(stub)
    await fire(stub, 'tool_execution_end', {
      toolCallId: 'call-write',
      toolName: 'write',
      args: { path: join(SCRATCH, 'work.ts') },
      isError: false
    })

    const payload = await publishTodos(stub, [{ content: 'Write the file', status: 'completed' }])

    expect(payload.todos?.some((todo) => /commit/i.test(todo.content))).toBe(false)
    expect(payload.addedTask).toBeUndefined()
    expect(stub.messages).toEqual([])
  })
})
