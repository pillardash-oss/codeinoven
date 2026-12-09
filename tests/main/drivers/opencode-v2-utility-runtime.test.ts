import { describe, expect, it } from 'vitest'

import { prepareOpenCodeV2UtilityRuntime } from '../../../src/main/drivers/opencode-v2/v2-utility-runtime'
import { OPENCODE_V2_CONFIG_CONTENT_ENV } from '../../../src/main/opencode-v2/opencode-v2-server'
import { GATEWAY_UTILITY_ID_PREFIX } from '../../../src/lib/utility-ids'
import type { UtilityDefinition } from '../../../src/lib/types/utility'

const GATEWAY_TIMEOUT_MS = 30 * 60 * 1000

/** A stdio MCP utility bound to OpenCode under the name the transport uses. */
function mcpUtility(input: { id: string; name: string; transportName: string }) {
  return {
    utility: {
      id: input.id,
      kind: 'mcp',
      name: input.name,
      description: '',
      enabled: true,
      activation: 'on_demand',
      scope: 'global',
      config: { transport: 'stdio', command: 'node', args: ['server.mjs'] },
      credentials: [],
      harnessBindings: [
        { harnessId: 'opencode', strategy: 'mcp', transportName: input.transportName }
      ],
      appOwned: true,
      createdAt: 0,
      updatedAt: 0
    } as unknown as UtilityDefinition,
    binding: { harnessId: 'opencode', strategy: 'mcp' as const, transportName: input.transportName }
  }
}

async function prepare(input: { gatewayRequestTimeoutMs?: number }) {
  const overlay = await prepareOpenCodeV2UtilityRuntime(
    {
      projectPath: '/projects/example',
      resolvedUtilities: [
        mcpUtility({
          id: `${GATEWAY_UTILITY_ID_PREFIX}thread-1`,
          name: 'utilities',
          transportName: 'utilities'
        }),
        mcpUtility({ id: 'user:firecrawl', name: 'firecrawl', transportName: 'firecrawl' })
      ],
      ...(input.gatewayRequestTimeoutMs === undefined
        ? {}
        : { gatewayRequestTimeoutMs: input.gatewayRequestTimeoutMs })
    },
    'opencode'
  )
  const content = overlay.env?.[OPENCODE_V2_CONFIG_CONTENT_ENV]
  if (!content) throw new Error('the V2 runtime did not publish a config document')
  return JSON.parse(content) as {
    mcp: { servers: Record<string, Record<string, unknown>> }
  }
}

describe('the V2 gateway server config', () => {
  /**
   * The gateway can hold a call while a card is on screen (`cio_ask_secret`, an
   * approval, a question). The harness's own MCP request timeout is far shorter
   * than a human, so a raised timeout is what keeps the answer connected: V1
   * raised it and V2 did not, which turned a card the user was still answering
   * into a client timeout.
   */
  it('carries the turn gateway timeout on the gateway server', async () => {
    const config = await prepare({ gatewayRequestTimeoutMs: GATEWAY_TIMEOUT_MS })

    expect(config.mcp.servers['utilities']?.['timeout']).toBe(GATEWAY_TIMEOUT_MS)
  })

  it('leaves every other server on the harness default', async () => {
    const config = await prepare({ gatewayRequestTimeoutMs: GATEWAY_TIMEOUT_MS })

    expect(config.mcp.servers['firecrawl']?.['timeout']).toBeUndefined()
  })

  it('omits the key entirely when the turn carries no deadline', async () => {
    const config = await prepare({})

    expect(config.mcp.servers['utilities']).not.toHaveProperty('timeout')
  })
})
