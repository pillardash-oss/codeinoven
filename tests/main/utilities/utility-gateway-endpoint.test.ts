/**
 * A gateway server the harness keeps alive must follow the live app.
 *
 * The token file stops a long-lived server from refusing every call in a later
 * turn. The endpoint is frozen too: a bridge spawned before the app rebound its
 * loopback listener   a restart, a sibling instance taking the session over   keeps
 * calling a port nothing listens on, which the harness reports as the opaque
 * `fetch failed` and which reads to the agent as a dead capability layer.
 *
 * The bridge also used to give up after undici's own 300-second headers timeout,
 * which is shorter than the card deadline the app publishes: a secret card
 * answered at five minutes came back as `fetch failed` while it was still on
 * screen. These tests run the real generated bridge and prove it follows the
 * published endpoint, waits the published deadline, and says which failure it hit.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { UTILITY_SEARCH_TOOL_NAME } from '../../../src/lib/gateway-tools'
import {
  GATEWAY_ENDPOINT_FILE_ENV,
  buildUtilityGatewayScript,
  gatewayEndpointFilePath,
  gatewayUtility
} from '../../../src/main/utilities/utility-orchestration/utility-gateway-scripts'
import { GATEWAY_UTILITY_ID_PREFIX } from '../../../src/lib/utility-ids'
import { removeTempRoot } from '../../helpers/temp-root'

interface FakeGateway {
  url: string
  tokens: string[]
  close: () => Promise<void>
}

/** A gateway that answers after `delayMs`, so one test can outlive its deadline. */
async function startFakeGateway(
  options: { delayMs?: number; body?: string } = {}
): Promise<FakeGateway> {
  const tokens: string[] = []
  const server: Server = createServer(
    (request: IncomingMessage, response: ServerResponse): void => {
      tokens.push(String(request.headers.authorization ?? '').replace(/^Bearer /u, ''))
      const answer = (): void => {
        if (response.destroyed) return
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(options.body ?? JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }))
      }
      if (options.delayMs) setTimeout(answer, options.delayMs)
      else answer()
    }
  )
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    tokens,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections()
        server.close(() => done())
      })
  }
}

/** One live bridge process, answering by JSON-RPC id like a real MCP client. */
class BridgeProcess {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #pending = new Map<number, (answer: Record<string, unknown>) => void>()
  #buffer = ''
  #nextId = 1

  constructor(scriptPath: string, environment: NodeJS.ProcessEnv) {
    this.#child = spawn(process.execPath, [scriptPath], { env: environment })
    this.#child.stdout.setEncoding('utf8')
    this.#child.stdout.on('data', (chunk: string) => {
      this.#buffer += chunk
      let newline = this.#buffer.indexOf('\n')
      while (newline >= 0) {
        const line = this.#buffer.slice(0, newline)
        this.#buffer = this.#buffer.slice(newline + 1)
        newline = this.#buffer.indexOf('\n')
        if (!line.trim()) continue
        const message = JSON.parse(line) as { id?: number }
        const settle = message.id === undefined ? undefined : this.#pending.get(message.id)
        if (message.id !== undefined && settle) {
          this.#pending.delete(message.id)
          settle(message as Record<string, unknown>)
        }
      }
    })
  }

  async call(): Promise<Record<string, unknown>> {
    const id = this.#nextId
    this.#nextId += 1
    const answer = new Promise<Record<string, unknown>>((resolve) => {
      this.#pending.set(id, resolve)
    })
    this.#child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: UTILITY_SEARCH_TOOL_NAME, arguments: { query: 'svelte' } }
      })}\n`
    )
    return answer
  }

  stop(): void {
    this.#child.kill()
  }
}

const sandboxes: string[] = []
const bridges: BridgeProcess[] = []
const gateways: FakeGateway[] = []

afterEach(async () => {
  for (const bridge of bridges.splice(0)) bridge.stop()
  for (const gateway of gateways.splice(0)) await gateway.close()
  for (const sandbox of sandboxes.splice(0)) await removeTempRoot(sandbox)
})

async function sandbox(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'codeinoven-gateway-endpoint-'))
  sandboxes.push(directory)
  return directory
}

/** The bridge as the app writes it for one turn, with the endpoint published. */
async function startBridge(input: {
  environmentUrl: string
  environmentToken: string
  endpointFile: string
}): Promise<BridgeProcess> {
  const directory = await sandbox()
  const scriptPath = join(directory, 'bridge.mjs')
  await writeFile(scriptPath, buildUtilityGatewayScript(), 'utf8')
  const bridge = new BridgeProcess(scriptPath, {
    PATH: process.env['PATH'] ?? '',
    ELECTRON_RUN_AS_NODE: '1',
    CODEINOVEN_UTILITY_BRIDGE_URL: input.environmentUrl,
    CODEINOVEN_UTILITY_BRIDGE_TOKEN: input.environmentToken,
    [GATEWAY_ENDPOINT_FILE_ENV]: input.endpointFile
  })
  bridges.push(bridge)
  return bridge
}

async function publishEndpoint(
  path: string,
  endpoint: { url: string; token: string; timeoutMs: number }
): Promise<void> {
  await writeFile(path, JSON.stringify(endpoint), 'utf8')
}

describe('the endpoint a long-lived gateway server follows', () => {
  it('calls the published listener instead of the one its launch carried', async () => {
    const directory = await sandbox()
    const endpointFile = join(directory, 'endpoint.json')
    const live = await startFakeGateway()
    gateways.push(live)
    await publishEndpoint(endpointFile, { url: live.url, token: 'live-token', timeoutMs: 5_000 })
    const bridge = await startBridge({
      environmentUrl: 'http://127.0.0.1:1',
      environmentToken: 'stale-token',
      endpointFile
    })

    const answer = await bridge.call()

    expect(answer['error']).toBeUndefined()
    expect(live.tokens).toEqual(['live-token'])
  })

  it('follows the listener when the app publishes a new one, with no restart', async () => {
    const directory = await sandbox()
    const endpointFile = join(directory, 'endpoint.json')
    const first = await startFakeGateway()
    const second = await startFakeGateway()
    gateways.push(first, second)
    await publishEndpoint(endpointFile, { url: first.url, token: 'turn-one', timeoutMs: 5_000 })
    const bridge = await startBridge({
      environmentUrl: first.url,
      environmentToken: 'turn-one',
      endpointFile
    })

    await bridge.call()
    // The app is restarted (or another instance takes the session over) and
    // publishes its own listener for the same session.
    await publishEndpoint(endpointFile, { url: second.url, token: 'turn-two', timeoutMs: 5_000 })
    await first.close()
    const answer = await bridge.call()

    expect(answer['error']).toBeUndefined()
    expect(second.tokens).toEqual(['turn-two'])
  })

  it('waits the published deadline and names the timeout instead of a bare failure', async () => {
    const directory = await sandbox()
    const endpointFile = join(directory, 'endpoint.json')
    const slow = await startFakeGateway({ delayMs: 2_000 })
    gateways.push(slow)
    await publishEndpoint(endpointFile, { url: slow.url, token: 'token', timeoutMs: 150 })
    const bridge = await startBridge({
      environmentUrl: slow.url,
      environmentToken: 'token',
      endpointFile
    })

    const answer = await bridge.call()
    const error = answer['error'] as { message?: string } | undefined

    expect(error?.message).toContain('did not answer within 0 seconds')
    // The address is named, because "fetch failed" told nobody which listener died.
    expect(error?.message).toContain(slow.url)
  })

  it('refuses an empty answer with what happened rather than a parse error', async () => {
    const directory = await sandbox()
    const endpointFile = join(directory, 'endpoint.json')
    const empty = await startFakeGateway({ body: '' })
    gateways.push(empty)
    await publishEndpoint(endpointFile, { url: empty.url, token: 'token', timeoutMs: 5_000 })
    const bridge = await startBridge({
      environmentUrl: empty.url,
      environmentToken: 'token',
      endpointFile
    })

    const answer = await bridge.call()
    const error = answer['error'] as { message?: string } | undefined

    expect(error?.message).toContain('no body')
  })
})

describe('where the app publishes that endpoint', () => {
  it('keys the endpoint file by session, beside the token file', () => {
    expect(gatewayEndpointFilePath('ses_one')).not.toBe(gatewayEndpointFilePath('ses_two'))
    expect(gatewayEndpointFilePath('ses_one')).toContain('ses_one')
  })

  it('hands the published endpoints to the harness in the gateway environment', () => {
    const request = { harnessId: 'opencode', projectId: 'project', threadId: 'thread' }
    const resolved = gatewayUtility(
      request,
      '/scripts/bridge.mjs',
      'http://127.0.0.1:1',
      'token',
      '/tokens/ses_one.token',
      '/tokens/ses_one.endpoint.json'
    )
    if (resolved.utility.kind !== 'mcp') throw new Error('the gateway is an MCP utility')
    const environment = resolved.utility.config.environment ?? {}

    expect(resolved.utility.id).toBe(`${GATEWAY_UTILITY_ID_PREFIX}thread`)
    expect(environment[GATEWAY_ENDPOINT_FILE_ENV]).toBe('/tokens/ses_one.endpoint.json')
    expect(environment['CODEINOVEN_UTILITY_BRIDGE_TOKEN_FILE']).toBe('/tokens/ses_one.token')
  })
})
