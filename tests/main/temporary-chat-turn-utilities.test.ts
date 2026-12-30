/**
 * A temporary (side) chat is a real user turn, so it must run the same turn
 * utility pipeline as every other turn.
 *
 * Skipping `prepareTurnUtilities` left the session's `cio_*` gateway tools
 * registered by the Pi extension without an endpoint published for the turn,
 * so the first app-tool call in an "Explain" quick chat answered "The app's own
 * tool transport is not armed for this turn". These tests lock in that a
 * temporary turn prepares the gateway, hands its instructions to the model,
 * uses the prepared transport instead of a pre-gateway isolated server, and
 * cleans its utility turn up even when the prompt fails.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: vi.fn((): unknown[] => []) },
  app: { isPackaged: false, getPath: () => '/tmp' },
  ipcMain: { handle: () => undefined },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8')
  }
}))

import { ChatEngineTemporaryChats } from '../../src/main/chat/chat-engine/chat-engine-temporary-chats'
import { ChatEngineUtilities } from '../../src/main/chat/chat-engine/chat-engine-utilities'
import type { ChatEngine } from '../../src/main/chat/chat-engine'
import type { AgentMessage, ThreadSettings } from '../../src/lib/types'
import type { HarnessDriver, SendPromptOptions } from '../../src/main/drivers/driver.interface'
import type { TemporaryChatSession } from '../../src/main/chat/chat-engine/chat-engine-types'

const PROJECT_ID = 'project-temp'
const THREAD_ID = 'thread-temp'
const TEMP_CHAT_ID = 'temp-chat-1'
const PROJECT_PATH = '/work/project'
const SESSION_ID = 'ses_temp_1'
const GATEWAY_ID = 'gateway-temp-1'
const GATEWAY_INSTRUCTIONS = 'APP GATEWAY INSTRUCTIONS FOR THIS TURN'

const settings: ThreadSettings = {
  harnessId: 'pi',
  providerId: 'pi',
  modelId: 'model',
  thinkingLevel: 'minimal',
  permissionLevel: 'full_access'
}

const assistantMessage: AgentMessage = {
  id: 'assistant-1',
  role: 'assistant',
  parts: [{ type: 'text', id: 'text-1', messageID: 'assistant-1', text: 'Answer' }],
  createdAt: Date.now()
}

function makeDriver(overrides: Record<string, unknown> = {}): HarnessDriver {
  return {
    id: 'pi',
    name: 'Pi',
    capabilities: {},
    createSession: vi.fn(async () => SESSION_ID),
    sendPrompt: vi.fn(async () => undefined),
    steerPrompt: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
    loadMessages: vi.fn(async () => [assistantMessage]),
    ...overrides
  } as unknown as HarnessDriver
}

interface Fixture {
  unit: ChatEngineTemporaryChats
  driver: HarnessDriver
  prepareTurnUtilities: ReturnType<typeof vi.fn>
  cleanupTurnUtilities: ReturnType<typeof vi.fn>
  state: {
    temporaryChats: Map<string, TemporaryChatSession>
    completionWaiters: Map<string, unknown>
    utilityTurns: Map<string, { gateway: { id: string } }>
  }
  host: {
    sessionStatuses: Map<string, unknown>
  }
  close: () => Promise<void>
}

function fixture(driver: HarnessDriver): Fixture {
  const state = {
    temporaryChats: new Map<string, TemporaryChatSession>(),
    completionWaiters: new Map<string, unknown>(),
    temporaryChatDisplayMessages: new Map<string, unknown>(),
    outboundMessageIdsBySession: new Map<string, Set<string>>(),
    sessionModelIds: new Map<string, unknown>(),
    utilityTurns: new Map<string, { gateway: { id: string } }>()
  }
  const prepareTurnUtilities = vi.fn(
    async (
      _driver: unknown,
      _projectId: string,
      _threadId: string,
      sessionId: string
    ): Promise<string> => {
      state.utilityTurns.set(sessionId, { gateway: { id: GATEWAY_ID } })
      return GATEWAY_INSTRUCTIONS
    }
  )
  const cleanupTurnUtilities = vi.fn(async () => undefined)
  const host = {
    sessionRegistry: new Map<string, unknown>(),
    sessionStatuses: new Map<string, unknown>(),
    state: {
      ...state,
      reasoningTimes: new Map<string, unknown>(),
      toolTimes: new Map<string, unknown>(),
      accountRegistry: { resolveForProvider: vi.fn(async () => ({ id: 'account-1' })) },
      memoryService: {
        formatCurrent: vi.fn(async () => ''),
        reminderCurrent: vi.fn(async () => '')
      }
    },
    units: {
      turns: { markHarnessActive: vi.fn() },
      misc: { ensureGlobalBrowserScope: vi.fn(async () => undefined) },
      'turns-dispatch': { driverForRuntime: vi.fn(() => driver) },
      'turns-sessions': { waitForSessionCompletion: vi.fn(async () => undefined) },
      'runtime-agents': { selectedModelInputBudget: vi.fn(() => 100_000) },
      utilities: { prepareTurnUtilities, cleanupTurnUtilities },
      'messages-write': { recordEphemeralTurnUsage: vi.fn() },
      'runtime-connectivity': { clearCompletionWaiter: vi.fn() },
      permissions: { clearPendingPermissionsForSession: vi.fn() }
    },
    threadManager: {
      getThread: vi.fn(async () => ({
        id: THREAD_ID,
        projectId: PROJECT_ID,
        title: 'Parent thread',
        scopeBucketId: 'scope-1',
        settings
      }))
    },
    resolve: vi.fn(async () => ({ driver, projectPath: PROJECT_PATH })),
    registerSession: vi.fn(),
    broadcast: vi.fn(),
    loadMessages: vi.fn(async () => [] as AgentMessage[])
  }
  const unit = new ChatEngineTemporaryChats(host as unknown as ChatEngine)
  vi.spyOn(unit, 'notifyTemporaryChatCompletion').mockResolvedValue(undefined)
  return {
    unit,
    driver,
    prepareTurnUtilities,
    cleanupTurnUtilities,
    state,
    host,
    close: async () => {
      await unit.closeTemporaryChat(TEMP_CHAT_ID)
    }
  }
}

describe('a temporary chat turn', () => {
  it('prepares the turn utility gateway and includes its instructions in the prompt', async () => {
    const driver = makeDriver()
    const { unit, prepareTurnUtilities, cleanupTurnUtilities, close } = fixture(driver)
    try {
      const response = await unit.sendTemporaryPrompt(
        PROJECT_ID,
        THREAD_ID,
        TEMP_CHAT_ID,
        settings,
        'Explain this',
        [],
        undefined,
        'parent conversation recap'
      )

      expect(response).toEqual(assistantMessage)
      expect(prepareTurnUtilities).toHaveBeenCalledTimes(1)
      const prepareCall = prepareTurnUtilities.mock.calls[0] as unknown[]
      expect(prepareCall[0]).toBe(driver)
      expect(prepareCall[1]).toBe(PROJECT_ID)
      expect(prepareCall[2]).toBe(THREAD_ID)
      expect(prepareCall[3]).toBe(SESSION_ID)
      expect(prepareCall[4]).toBe(PROJECT_PATH)
      expect(prepareCall[5]).toMatchObject({ permissionLevel: 'auto_review' })
      expect(prepareCall[7]).toBe('Parent thread')
      expect(prepareCall[8]).toBe('scope-1')

      const sendPrompt = driver.sendPrompt as unknown as ReturnType<typeof vi.fn>
      expect(sendPrompt).toHaveBeenCalledTimes(1)
      const request = sendPrompt.mock.calls[0]?.[1] as SendPromptOptions
      expect(request.systemPrompt).toContain('You are answering inside a temporary')
      expect(request.systemPrompt).toContain(GATEWAY_INSTRUCTIONS)
      expect(request.readOnly).toBe(true)
      expect(request.settings?.permissionLevel).toBe('auto_review')

      expect(cleanupTurnUtilities).toHaveBeenCalledWith(SESSION_ID, GATEWAY_ID)
    } finally {
      await close()
    }
  })

  it('reports whether the temporary chat turn is still working', async () => {
    const driver = makeDriver()
    const { unit, state, host, close } = fixture(driver)
    try {
      expect(unit.getTemporaryChatStatus(TEMP_CHAT_ID)).toEqual({ active: false })
      state.temporaryChats.set(TEMP_CHAT_ID, {
        id: TEMP_CHAT_ID,
        kind: 'chat',
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        projectPath: PROJECT_PATH,
        driverId: 'pi',
        accountId: 'account-1',
        providerId: 'pi',
        sessionId: SESSION_ID,
        contextApplied: false,
        inactivityMs: 1000,
        expiresAt: 1234,
        expiryTimer: setTimeout(() => {}, 1000)
      })
      host.sessionStatuses.set(SESSION_ID, { state: 'working' })
      expect(unit.getTemporaryChatStatus(TEMP_CHAT_ID)).toEqual({
        active: true,
        working: true,
        expiresAt: 1234
      })
      host.sessionStatuses.set(SESSION_ID, { state: 'idle' })
      expect(unit.getTemporaryChatStatus(TEMP_CHAT_ID)?.working).toBe(false)
    } finally {
      await close()
    }
  })

  it('cleans its utility turn up when the prompt fails', async () => {
    const driver = makeDriver({
      sendPrompt: vi.fn(async () => {
        throw new Error('provider refused the turn')
      })
    })
    const { unit, cleanupTurnUtilities, close } = fixture(driver)
    try {
      await expect(
        unit.sendTemporaryPrompt(
          PROJECT_ID,
          THREAD_ID,
          TEMP_CHAT_ID,
          settings,
          'Explain this',
          [],
          undefined,
          'parent conversation recap'
        )
      ).rejects.toThrow('provider refused the turn')

      expect(cleanupTurnUtilities).toHaveBeenCalledWith(SESSION_ID, GATEWAY_ID)
    } finally {
      await close()
    }
  })

  it('uses the prepared transport instead of a gateway-less isolated server', async () => {
    const createIsolatedSession = vi.fn(async () => ({
      projectPath: PROJECT_PATH,
      sessionId: 'ses_isolated'
    }))
    const driver = makeDriver({
      prepareUtilityRuntime: vi.fn(async () => ({})),
      createIsolatedSession
    })
    const { unit, close } = fixture(driver)
    try {
      await unit.sendTemporaryPrompt(
        PROJECT_ID,
        THREAD_ID,
        TEMP_CHAT_ID,
        settings,
        'Explain this',
        [],
        undefined,
        'parent conversation recap'
      )

      expect(createIsolatedSession).not.toHaveBeenCalled()
      expect(driver.createSession).toHaveBeenCalledTimes(1)
      const sendPrompt = driver.sendPrompt as unknown as ReturnType<typeof vi.fn>
      expect(sendPrompt).toHaveBeenCalledTimes(1)
      expect(sendPrompt.mock.calls[0]).toHaveLength(2)
    } finally {
      await close()
    }
  })

  it('keeps an isolated session for a driver without a prepared utility runtime', async () => {
    const isolated = { projectPath: PROJECT_PATH, sessionId: 'ses_isolated' }
    const createIsolatedSession = vi.fn(async () => isolated)
    const driver = makeDriver({
      createIsolatedSession,
      disposeIsolatedSession: vi.fn()
    })
    const { unit, close } = fixture(driver)
    try {
      await unit.sendTemporaryPrompt(
        PROJECT_ID,
        THREAD_ID,
        TEMP_CHAT_ID,
        settings,
        'Explain this',
        [],
        undefined,
        'parent conversation recap'
      )

      expect(createIsolatedSession).toHaveBeenCalledTimes(1)
      expect(driver.createSession).not.toHaveBeenCalled()
      const sendPrompt = driver.sendPrompt as unknown as ReturnType<typeof vi.fn>
      expect(sendPrompt).toHaveBeenCalledTimes(1)
      expect(sendPrompt.mock.calls[0]?.[2]).toMatchObject({ sessionId: 'ses_isolated' })
    } finally {
      await close()
    }
  })
})

describe('utility turn cleanup on a shared thread', () => {
  it('does not purge thread secret files while another turn of that thread is live', async () => {
    const purgeSecretFiles = vi.fn(async () => undefined)
    const liveGatewayCleanup = vi.fn(async () => undefined)
    const tempGatewayCleanup = vi.fn(async () => undefined)
    const utilityTurns = new Map<string, unknown>([
      [
        'ses_temp',
        {
          driver: { id: 'pi' },
          projectId: PROJECT_ID,
          projectPath: PROJECT_PATH,
          threadId: THREAD_ID,
          gateway: { id: 'gw-temp', cleanup: tempGatewayCleanup }
        }
      ],
      [
        'ses_parent',
        {
          driver: { id: 'pi' },
          projectId: PROJECT_ID,
          projectPath: PROJECT_PATH,
          threadId: THREAD_ID,
          gateway: { id: 'gw-parent', cleanup: liveGatewayCleanup }
        }
      ]
    ])
    const host = {
      state: { utilityTurns, agentSecrets: { purgeSecretFiles } }
    }
    const unit = new ChatEngineUtilities(host as unknown as ChatEngine)

    await unit.cleanupTurnUtilities('ses_temp', 'gw-temp')
    expect(tempGatewayCleanup).toHaveBeenCalledTimes(1)
    expect(purgeSecretFiles).not.toHaveBeenCalled()
    expect(utilityTurns.has('ses_temp')).toBe(false)

    await unit.cleanupTurnUtilities('ses_parent', 'gw-parent')
    expect(purgeSecretFiles).toHaveBeenCalledWith(THREAD_ID)
    expect(utilityTurns.has('ses_parent')).toBe(false)
  })
})
