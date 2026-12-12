/**
 * A gateway server the harness keeps alive must follow the turn behind it.
 *
 * Some harnesses spawn the app's gateway MCP server once and keep it for a whole
 * session: an ACP agent launches its MCP servers at session creation, and
 * OpenCode V2 keeps a session's turn server while a background command it
 * started is still running, so the same process is what runs the turn opencode
 * begins by itself when that command reports back. Such a server's environment
 * is frozen at its launch, so a token that only lives in the environment pins it
 * to the turn that spawned it   and every call in a later turn was refused by
 * the gateway it still pointed at, reading to the agent as an unreachable
 * capability layer.
 *
 * The bridge re-reads a token FILE on every call for exactly this. These tests
 * run the real generated bridge against a fake gateway and prove the token
 * follows the file: a rewritten file is the next turn's token, no restart.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { UTILITY_SEARCH_TOOL_NAME } from '../../../src/lib/gateway-tools'
import {
  buildUtilityGatewayScript,
  gatewayTokenFilePath,
  gatewayUtility
} from '../../../src/main/utilities/utility-orchestration/utility-gateway-scripts'
import { GATEWAY_UTILITY_ID_PREFIX } from '../../../src/lib/utility-ids'
import { removeTempRoot } from '../../helpers/temp-root'

interface FakeGateway {
  url: string
  /** Authorization header of every call, in arrival order. */
  tokens: string[]
  close: () => Promise<void>
}

async function startFakeGateway(): Promise<FakeGateway> {
  const tokens: string[] = []
  const server: Server = createServer((request, response) => {
    tokens.push(String(request.headers.authorization ?? '').replace(/^Bearer /u, ''))
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    tokens,
    close: () => new Promise<void>((done) => server.close(() => done()))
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
  const directory = await mkdtemp(join(tmpdir(), 'codeinoven-gateway-token-'))
  sandboxes.push(directory)
  return directory
}

/** The bridge as the app writes it for one turn, with the token file published. */
async function startBridge(input: {
  environmentToken: string
  tokenFile?: string
}): Promise<{ gateway: FakeGateway; bridge: BridgeProcess }> {
  const directory = await sandbox()
  const scriptPath = join(directory, 'bridge.mjs')
  await writeFile(scriptPath, buildUtilityGatewayScript(), 'utf8')
  const gateway = await startFakeGateway()
  gateways.push(gateway)
  const bridge = new BridgeProcess(scriptPath, {
    PATH: process.env['PATH'] ?? '',
    ELECTRON_RUN_AS_NODE: '1',
    CODEINOVEN_UTILITY_BRIDGE_URL: gateway.url,
    CODEINOVEN_UTILITY_BRIDGE_TOKEN: input.environmentToken,
    ...(input.tokenFile ? { CODEINOVEN_UTILITY_BRIDGE_TOKEN_FILE: input.tokenFile } : {})
  })
  bridges.push(bridge)
  return { gateway, bridge }
}

describe('the gateway token a long-lived server follows', () => {
  it('prefers the token file over the token its launch carried', async () => {
    const directory = await sandbox()
    const tokenFile = join(directory, 'turn.token')
    await writeFile(tokenFile, 'turn-one-token\n', 'utf8')
    const { gateway, bridge } = await startBridge({
      environmentToken: 'stale-launch-token',
      tokenFile
    })

    await bridge.call()

    expect(gateway.tokens).toEqual(['turn-one-token'])
  })

  it('answers a call in the NEXT turn after the file is rewritten, with no restart', async () => {
    const directory = await sandbox()
    const tokenFile = join(directory, 'turn.token')
    await writeFile(tokenFile, 'turn-one-token', 'utf8')
    const { gateway, bridge } = await startBridge({
      environmentToken: 'stale-launch-token',
      tokenFile
    })

    await bridge.call()
    // The next turn (a steer, or the turn the harness starts by itself when its
    // background command reports back) rewrites the same file.
    await writeFile(tokenFile, 'turn-two-token', 'utf8')
    const answer = await bridge.call()

    expect(gateway.tokens).toEqual(['turn-one-token', 'turn-two-token'])
    // The rewritten token is the one the call was authorized with, so the answer
    // is a result rather than the gateway's refusal.
    expect(answer['error']).toBeUndefined()
  })

  it('falls back to the launch token while no file is published', async () => {
    const { gateway, bridge } = await startBridge({ environmentToken: 'launch-token' })

    await bridge.call()

    expect(gateway.tokens).toEqual(['launch-token'])
  })
})

describe('where the app publishes that file', () => {
  it('keys the token file by session, so one live gateway per session', () => {
    expect(gatewayTokenFilePath('ses_one')).not.toBe(gatewayTokenFilePath('ses_two'))
    // A session key, never a turn id: the path has to survive the turn that wrote
    // it, which is the whole reason the file exists.
    expect(gatewayTokenFilePath('ses_one')).toBe(gatewayTokenFilePath('ses_one'))
    expect(gatewayTokenFilePath('ses_one')).toContain('ses_one')
  })

  it('hands the published path to the harness only when the app wrote one', () => {
    const request = { harnessId: 'opencode', projectId: 'project', threadId: 'thread' }
    const withFile = gatewayUtility(
      request,
      '/scripts/bridge.mjs',
      'http://127.0.0.1:1',
      'token',
      '/tokens/ses_one.token'
    )
    const withoutFile = gatewayUtility(
      request,
      '/scripts/bridge.mjs',
      'http://127.0.0.1:1',
      'token'
    )

    expect(withFile.utility.id).toBe(`${GATEWAY_UTILITY_ID_PREFIX}thread`)
    const environment = (resolved: typeof withFile): Record<string, string> => {
      if (resolved.utility.kind !== 'mcp') throw new Error('the gateway is an MCP utility')
      return resolved.utility.config.environment ?? {}
    }
    expect(environment(withFile)['CODEINOVEN_UTILITY_BRIDGE_TOKEN_FILE']).toBe(
      '/tokens/ses_one.token'
    )
    expect(environment(withFile)['CODEINOVEN_UTILITY_BRIDGE_TOKEN']).toBe('token')
    expect(environment(withoutFile)['CODEINOVEN_UTILITY_BRIDGE_TOKEN_FILE']).toBeUndefined()
  })
})
