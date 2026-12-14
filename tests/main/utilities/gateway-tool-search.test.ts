import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => resolve('.cio/tmp/gateway-tool-search') },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(`encrypted:${value}`),
    decryptStringAsync: async (value: Buffer) => ({
      result: value.toString().replace(/^encrypted:/, ''),
      shouldReEncrypt: false
    })
  }
}))

import { StorageEngine } from '../../../src/main/storage/storage-engine'
import {
  UtilityOrchestrationService,
  type UtilityTurnGateway,
  type UtilityTurnRequest
} from '../../../src/main/utilities/utility-orchestration-service'
import { UtilityRegistryService } from '../../../src/main/utilities/utility-registry-service'
import { GATEWAY_TOOLS, UTILITY_SEARCH_TOOL_NAME } from '../../../src/lib/gateway-tools'
import { PAWN_AGENT_TOOL_NAME } from '../../../src/lib/pawn-tools'
import { CREATE_PRD_TOOL_NAME } from '../../../src/lib/engineering-tools'

/**
 * `cio_util_find` has to answer for app-owned tools.
 *
 * A pi thread was told to hand overflow work to a pawn agent and searched for
 * `cio_pawn_agent`. The route registered the tool and granted it for the turn,
 * but the search answered with unrelated utilities and `notFound: false`, so the
 * model reported that the tool did not exist and worked around it. These tests
 * drive the real `/search` route so the answer a harness actually receives is
 * the one under test.
 */

let storage: StorageEngine
let service: UtilityOrchestrationService
let root: string

beforeEach(async () => {
  await mkdir(resolve('.cio/tmp/gateway-tool-search'), { recursive: true })
  root = await mkdtemp(resolve('.cio/tmp/gateway-tool-search/turn-'))
  storage = new StorageEngine(root)
  await storage.initialize()
  vi.spyOn(UtilityRegistryService.prototype, 'resolve').mockResolvedValue([])
  service = new UtilityOrchestrationService(storage)
})

afterEach(async () => {
  await service?.dispose()
  vi.restoreAllMocks()
  if (root) await rm(root, { recursive: true, force: true })
})

function request(overrides: Partial<UtilityTurnRequest> = {}): UtilityTurnRequest {
  return {
    harnessId: 'pi',
    projectId: 'project-probe',
    threadId: 'thread-probe',
    projectPath: root,
    sessionId: 'session-probe',
    nativeCapabilities: ['computer_use'],
    permissionLevel: 'auto_review',
    budgetContext: {
      selectedModelInputTokens: 16000,
      composedTurnTokens: 1000,
      parentTurnId: 'parent'
    },
    attributeReinjectedResult: () => undefined,
    saveAssistantCheckpoint: async () => ({ path: root }),
    saveAssistantReporting: async () => undefined,
    ...overrides
  }
}

async function call(
  gateway: UtilityTurnGateway,
  name: string,
  input: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const endpoint = gateway.directEndpoint
  const route = GATEWAY_TOOLS.find((tool) => tool.name === name)?.route
  if (!endpoint || !route) throw new Error('Missing gateway endpoint or route')
  const response = await fetch(endpoint.url + route, {
    method: 'POST',
    headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(input)
  })
  const result: unknown = await response.json()
  const body =
    typeof result === 'object' && result !== null && 'structuredContent' in result
      ? (result.structuredContent as Record<string, unknown>)
      : (result as Record<string, unknown>)
  return { status: response.status, body }
}

interface AppToolEntry {
  id: string
  callDirectly: boolean
  loadThrough: string
  description: string
}

function appToolsOf(body: Record<string, unknown>): AppToolEntry[] {
  const entries = body['appTools']
  return Array.isArray(entries) ? (entries as AppToolEntry[]) : []
}

describe('app-owned tools in a capability search', () => {
  it('names a pawn agent and the path that reaches it', async () => {
    const gateway = await service.startTurn(request())
    const search = await call(gateway, UTILITY_SEARCH_TOOL_NAME, {
      query: PAWN_AGENT_TOOL_NAME
    })

    expect(search.status).toBe(200)
    const pawn = appToolsOf(search.body).find(({ id }) => id === PAWN_AGENT_TOOL_NAME)
    expect(pawn?.callDirectly).toBe(false)
    expect(pawn?.loadThrough).toBe('cio:gateway')
    expect(pawn?.description).toContain('cio:gateway')
    expect(search.body['notFound']).toBe(false)
  })

  it('finds a pawn agent from a natural-language request too', async () => {
    const gateway = await service.startTurn(request())
    const search = await call(gateway, UTILITY_SEARCH_TOOL_NAME, {
      query: 'pawn agent worker thread on another harness'
    })
    expect(
      appToolsOf(search.body).map(({ id }) => id),
      JSON.stringify(search.body)
    ).toContain(PAWN_AGENT_TOOL_NAME)
  })

  it('never names an artifact tool the turn was not granted', async () => {
    const gateway = await service.startTurn(request())
    const search = await call(gateway, UTILITY_SEARCH_TOOL_NAME, { query: CREATE_PRD_TOOL_NAME })
    expect(appToolsOf(search.body).map(({ id }) => id)).not.toContain(CREATE_PRD_TOOL_NAME)
  })
})
