import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => resolve('.cio/tmp/memory-proposal-tool') },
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
  type MemoryProposalToolExecutor,
  type UtilityTurnGateway,
  type UtilityTurnRequest
} from '../../../src/main/utilities/utility-orchestration-service'
import { UtilityRegistryService } from '../../../src/main/utilities/utility-registry-service'
import {
  CORE_GATEWAY_TOOL_NAMES,
  GATEWAY_TOOLS,
  PROPOSE_MEMORY_TOOL_NAME
} from '../../../src/lib/gateway-tools'
import { ChatEngineMemory } from '../../../src/main/chat/chat-engine/chat-engine-memory'
import { MemoryService } from '../../../src/main/chat/memory-service'
import type { Thread } from '../../../src/lib/types'
import type { ChatEngine } from '../../../src/main/chat/chat-engine'

let storage: StorageEngine
let service: UtilityOrchestrationService
let root: string
const temporaryRoots: string[] = []

beforeEach(async () => {
  await mkdir(resolve('.cio/tmp/memory-proposal-tool'), { recursive: true })
  root = await mkdtemp(resolve('.cio/tmp/memory-proposal-tool/turn-'))
  storage = new StorageEngine(root)
  await storage.initialize()
  vi.spyOn(UtilityRegistryService.prototype, 'resolve').mockResolvedValue([])
  service = new UtilityOrchestrationService(storage)
})

afterEach(async () => {
  await service?.dispose()
  vi.restoreAllMocks()
  if (root) await rm(root, { recursive: true, force: true })
  await Promise.all(
    temporaryRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  )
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
  return { status: response.status, body: result as Record<string, unknown> }
}

describe('cio_propose_memory gateway tool', () => {
  it('publishes a callable core tool with the required proposal fields', () => {
    const tool = GATEWAY_TOOLS.find((entry) => entry.name === PROPOSE_MEMORY_TOOL_NAME)
    expect(PROPOSE_MEMORY_TOOL_NAME).toBe('cio_propose_memory')
    expect(tool).toBeDefined()
    expect(CORE_GATEWAY_TOOL_NAMES.has(PROPOSE_MEMORY_TOOL_NAME)).toBe(true)
    expect(tool?.route).toBe('/propose-memory')
    expect(tool?.inputSchema['required']).toEqual([
      'title',
      'content',
      'category',
      'priority',
      'scope'
    ])
    expect(tool?.description).toContain('during the turn')
  })

  it('is granted on every gateway turn and calls the executor with the turn context', async () => {
    const executor = vi.fn<MemoryProposalToolExecutor>(async () => ({
      status: 'pending_approval',
      proposalId: 'proposal-1'
    }))
    service.setMemoryProposalExecutor(executor)
    const gateway = await service.startTurn(request())
    expect(gateway.directEndpoint?.toolNames).toContain(PROPOSE_MEMORY_TOOL_NAME)

    const result = await call(gateway, PROPOSE_MEMORY_TOOL_NAME, {
      title: 'Use bun',
      content: 'Always run tests with bun, never npm.',
      category: 'project-rule',
      priority: 'high',
      scope: 'project'
    })
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({
      status: 'pending_approval',
      proposalId: 'proposal-1'
    })
    expect(executor).toHaveBeenCalledWith(
      {
        title: 'Use bun',
        content: 'Always run tests with bun, never npm.',
        category: 'project-rule',
        priority: 'high',
        scope: 'project'
      },
      expect.objectContaining({
        projectId: 'project-probe',
        threadId: 'thread-probe',
        sessionId: 'session-probe',
        harnessId: 'pi'
      })
    )
  })

  it('creates a pending proposal from the model call', async () => {
    const dir = await mkdtemp(resolve('.cio/tmp/memory-proposal-tool/memory-'))
    temporaryRoots.push(dir)
    const memoryStorage = new StorageEngine(dir)
    await memoryStorage.initialize()
    const memoryService = new MemoryService(memoryStorage)
    const thread = {
      id: 'thread-1',
      projectId: 'project-1',
      assistantId: undefined,
      assistantGettingStarted: false,
      scopeBucketId: undefined,
      settings: {
        harnessId: 'pi',
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    } as unknown as Thread
    const host = {
      storage: memoryStorage,
      threadManager: { getThread: async () => thread },
      state: { memoryService }
    } as unknown as ChatEngine
    const memory = new ChatEngineMemory(host)

    const result = await memory.runMemoryProposalTool(
      {
        title: 'Use bun',
        content: 'Always run tests with bun, never npm.',
        category: 'project-rule',
        priority: 'high',
        scope: 'project'
      },
      {
        projectId: 'project-1',
        threadId: 'thread-1',
        projectPath: dir,
        sessionId: 'session-1',
        harnessId: 'pi'
      }
    )

    expect(result).toMatchObject({ status: 'pending_approval', scopes: ['project'] })
    const proposals = await memoryService.getPendingProposals('project-1')
    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({
      label: 'Use bun',
      content: 'Always run tests with bun, never npm.',
      category: 'project-rule',
      priority: 'high',
      scopes: ['project'],
      status: 'pending'
    })
  })

  it('associates a models-category proposal with the current model', async () => {
    const dir = await mkdtemp(resolve('.cio/tmp/memory-proposal-tool/memory-'))
    temporaryRoots.push(dir)
    const memoryStorage = new StorageEngine(dir)
    await memoryStorage.initialize()
    const memoryService = new MemoryService(memoryStorage)
    const thread = {
      id: 'thread-1',
      projectId: 'project-1',
      assistantId: undefined,
      assistantGettingStarted: false,
      scopeBucketId: undefined,
      settings: {
        harnessId: 'pi',
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        thinkingLevel: 'low',
        permissionLevel: 'auto_review'
      }
    } as unknown as Thread
    const host = {
      storage: memoryStorage,
      threadManager: { getThread: async () => thread },
      state: { memoryService }
    } as unknown as ChatEngine
    const memory = new ChatEngineMemory(host)

    await memory.runMemoryProposalTool(
      {
        title: 'Keep replies short',
        content: 'Answer in two short paragraphs.',
        category: 'models',
        priority: 'medium',
        scope: 'project'
      },
      {
        projectId: 'project-1',
        threadId: 'thread-1',
        projectPath: dir,
        sessionId: 'session-1',
        harnessId: 'pi'
      }
    )

    const [proposal] = await memoryService.getPendingProposals('project-1')
    expect(proposal.modelKeys).toEqual(['pi:opencode-go:deepseek-v4.1-flash'])
  })
})
