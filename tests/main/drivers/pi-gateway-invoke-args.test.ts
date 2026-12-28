import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { piUtilityGatewayExtension } from '../../../src/main/drivers/pi-utility-gateway-extension'
import {
  CORE_GATEWAY_TOOL_NAMES,
  SESSION_ENVIRONMENT_ROUTE,
  PROCESS_LIST_TOOL_NAME,
  PROCESS_START_TOOL_NAME,
  PROCESS_STOP_TOOL_NAME
} from '../../../src/lib/gateway-tools'

/**
 * The generated pi extension is the only transport CodeInOven has for the
 * utility gateway on pi, and the app's invoke route rejects a call that carries
 * both `input` and `inputs`. That contract broke once here: the bridge always
 * sent `input: params.input ?? {}`, so every batched call was refused as "both"
 * no matter what the model passed. These tests load the real generated module,
 * register it against a fake pi, and assert the gateway request body it posts.
 */

interface RegisteredTool {
  name: string
  execute: (toolCallId: string, params: Record<string, unknown>) => Promise<unknown>
}

interface FakePi {
  registerTool: (tool: RegisteredTool) => void
  on: (event: string, handler: (event: Record<string, unknown>, ctx: unknown) => unknown) => void
}

interface LoadedExtension {
  default: (pi: FakePi) => void
}

let root: string
let server: Server
let endpoint: string
let posted: Record<string, unknown>[]
let tools: Map<string, RegisteredTool>
let handlers: Map<string, (event: Record<string, unknown>, ctx: unknown) => unknown>

beforeEach(async () => {
  root = await mkdtemp(resolve('.cio/tmp/pi-gateway-invoke-'))
  posted = []
  server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = []
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
    incoming.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {}
      posted.push(body)
      outgoing.writeHead(200, { 'content-type': 'application/json' })
      if (incoming.url === SESSION_ENVIRONMENT_ROUTE) {
        const command = typeof body['command'] === 'string' ? body['command'] : ''
        outgoing.end(
          JSON.stringify({
            environment: {
              ...(command === 'strict' ? {} : { CIO_TEST_COMMAND: command }),
              CIO_TEST_CWD: body['cwd']
            }
          })
        )
        return
      }
      outgoing.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('No server address')
  endpoint = `http://127.0.0.1:${address.port}`

  const handoffPath = join(root, 'gateway-handoff.json')
  await writeFile(handoffPath, JSON.stringify({ url: endpoint, token: 'test-token' }), 'utf8')
  process.env.CIO_GATEWAY_HANDOFF_PATH = handoffPath

  const source = piUtilityGatewayExtension()
  const modulePath = join(root, 'gateway-extension.mjs')
  await writeFile(
    modulePath,
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      reportDiagnostics: false
    }).outputText,
    'utf8'
  )
  const loaded = (await import(pathToFileURL(modulePath).href)) as LoadedExtension
  tools = new Map()
  handlers = new Map()
  loaded.default({
    registerTool: (tool) => {
      tools.set(tool.name, tool)
    },
    on: (event, handler) => {
      handlers.set(event, handler)
    }
  })
})

afterEach(async () => {
  delete process.env['CIO_TEST_COMMAND']
  delete process.env['CIO_TEST_CWD']
  delete process.env['CIO_GATEWAY_HANDOFF_PATH']
  await new Promise<void>((closed) => server.close(() => closed()))
  await rm(root, { recursive: true, force: true })
})

function tool(name: string): RegisteredTool {
  const found = tools.get(name)
  if (!found) throw new Error(`The generated extension did not register ${name}`)
  return found
}

describe('generated pi gateway bridge', () => {
  it('posts a batch call as inputs alone', async () => {
    await tool('cio_util_use').execute('call-1', {
      utility_id: 'cio:gateway',
      operation: 'catalog',
      inputs: [{ names: ['cio_util_use'] }, { names: ['cio_util_init'] }]
    })
    expect(posted).toHaveLength(1)
    const body = posted[0] ?? {}
    expect(body['inputs']).toEqual([{ names: ['cio_util_use'] }, { names: ['cio_util_init'] }])
    expect(Object.keys(body)).not.toContain('input')
  })

  it('posts a single call as input alone', async () => {
    await tool('cio_util_use').execute('call-2', {
      utility_id: 'cio:gateway',
      operation: 'catalog',
      input: { names: ['cio_util_use'] }
    })
    const body = posted[0] ?? {}
    expect(body['input']).toEqual({ names: ['cio_util_use'] })
    expect(Object.keys(body)).not.toContain('inputs')
  })

  it('defaults a single call to an empty input object', async () => {
    await tool('cio_util_use').execute('call-3', {
      utility_id: 'cio:gateway',
      operation: 'catalog'
    })
    const body = posted[0] ?? {}
    expect(body['input']).toEqual({})
    expect(Object.keys(body)).not.toContain('inputs')
  })

  it('posts an activation batch as inputs alone', async () => {
    await tool('cio_util_init').execute('call-4', {
      inputs: [{ utility_id: 'cio:gateway' }, { utility_id: 'cio:browser' }]
    })
    const body = posted[0] ?? {}
    expect(body['inputs']).toEqual([{ utility_id: 'cio:gateway' }, { utility_id: 'cio:browser' }])
    expect(Object.keys(body)).not.toContain('utility_id')
  })

  /**
   * A gateway tool the app grants but this extension never registers is a tool
   * the model cannot call, while the prompt and the refusal message still name
   * it. That is how a pi thread was refused every form of process stop and left
   * its own probe instances running: the three process routes were granted on
   * every turn, the shell block pointed at them by name, and none of them
   * existed in the session.
   */
  it('registers every gateway tool the app grant set names', () => {
    expect([...CORE_GATEWAY_TOOL_NAMES].filter((name) => !tools.has(name))).toEqual([])
  })
})

describe('generated pi process tools', () => {
  it('lists this thread’s processes with no arguments', async () => {
    await tool(PROCESS_LIST_TOOL_NAME).execute('call-5', {})
    expect(posted).toHaveLength(1)
    expect(posted[0]).toEqual({})
  })

  it('starts a process with only the fields the model passed', async () => {
    await tool(PROCESS_START_TOOL_NAME).execute('call-6', {
      command: 'bun run dev:probe',
      label: 'probe instance'
    })
    expect(posted[0]).toEqual({ command: 'bun run dev:probe', label: 'probe instance' })
    expect(Object.keys(posted[0] ?? {})).not.toContain('cwd')
  })

  it('stops an owned pid by number', async () => {
    await tool(PROCESS_STOP_TOOL_NAME).execute('call-7', { pid: 37337, force: true })
    expect(posted[0]).toEqual({ pid: 37337, force: true })
  })
})

describe('generated pi session environment', () => {
  const project = '/projects/demo'

  it('resolves the command about to run, not only the turn start', async () => {
    const handler = handlers.get('tool_call')
    expect(handler).toBeDefined()
    await handler?.(
      { toolName: 'bash', input: { command: 'cd packages/api && bun test' } },
      {
        cwd: project
      }
    )

    expect(posted.at(-1)).toEqual({
      cwd: project,
      command: 'cd packages/api && bun test'
    })
    expect(process.env['CIO_TEST_COMMAND']).toBe('cd packages/api && bun test')
    expect(process.env['CIO_TEST_CWD']).toBe(project)
  })

  it('unsets a value the next command no longer admits', async () => {
    const handler = handlers.get('tool_call')
    await handler?.({ toolName: 'bash', input: { command: 'ls' } }, { cwd: project })
    expect(process.env['CIO_TEST_COMMAND']).toBe('ls')

    await handler?.({ toolName: 'bash', input: { command: 'strict' } }, { cwd: project })
    expect(process.env['CIO_TEST_COMMAND']).toBeUndefined()
    expect(process.env['CIO_TEST_CWD']).toBe(project)
  })
})
