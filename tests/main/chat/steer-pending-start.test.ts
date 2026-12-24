import { describe, expect, it, vi } from 'vitest'
import type { AgentMessage, Thread, ThreadSettings } from '../../../src/lib/types'
import type { ChatEngine } from '../../../src/main/chat/chat-engine'
import { ChatEngineTurnsSteer } from '../../../src/main/chat/chat-engine/chat-engine-turns-steer'
import type { HarnessDriver } from '../../../src/main/drivers/driver.interface'

const SETTINGS: ThreadSettings = {
  harnessId: 'pi',
  providerId: 'anthropic',
  modelId: 'claude-sonnet-4',
  thinkingLevel: 'low',
  permissionLevel: 'auto_review'
}

function fakeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 'thread-1',
    projectId: 'project-1',
    providerId: 'anthropic',
    title: 'Thread',
    titleSource: 'auto',
    status: 'idle',
    pinned: false,
    archived: false,
    read: true,
    settings: SETTINGS,
    ...overrides
  } as unknown as Thread
}

function confirmedMessage(id: string): AgentMessage {
  return { id, role: 'user', parts: [] } as unknown as AgentMessage
}

interface FakeHostOptions {
  getThread: (projectId: string, threadId: string) => Promise<Thread | null>
  driver?: HarnessDriver
}

function makeHost(options: FakeHostOptions) {
  const confirmed = confirmedMessage('message-1')
  const sessionInfo = {
    driverId: 'pi',
    accountId: 'account-1',
    activeTurnPlanMode: false
  }
  const driver =
    options.driver ??
    ({
      name: 'fake',
      capabilities: { steering: true },
      steerPrompt: vi.fn(async () => undefined)
    } as unknown as HarnessDriver)
  const userMessage = confirmed
  const host = {
    state: {
      activeBrainstormSessions: new Map(),
      pendingThreadSendStarts: new Map<string, Set<Promise<void>>>(),
      heldSteers: new Map(),
      ovenChat: { remote: () => false, stop: async () => undefined },
      accountRegistry: { resolve: vi.fn(async () => ({ id: 'account-1' })) },
      pendingBrainstormTurns: new Set<string>(),
      outboundMessageIdsBySession: new Map(),
      pendingMemoryDecisions: new Map(),
      userAbortedSessions: new Set<string>(),
      cioUtilityThreads: new Set<string>(),
      cioDesignThreads: new Set<string>(),
      cioVideoThreads: new Set<string>()
    },
    sessionStatuses: new Map([['session-1', { state: 'working' }]]),
    sessionRegistry: new Map([['session-1', sessionInfo]]),
    threadManager: {
      getThread: vi.fn(options.getThread),
      upsertMessages: vi.fn(async () => undefined),
      deleteAppMessages: vi.fn(async () => undefined)
    },
    sendPrompt: vi.fn(async () => confirmed),
    resolve: vi.fn(async () => ({ driver, projectPath: '/project' })),
    units: {
      messages: { touchUserActivity: vi.fn() },
      'messages-write': {
        persistOutboundMessage: vi.fn(async () => userMessage)
      },
      turns: {
        validateProjectReferences: vi.fn(async () => [])
      },
      'runtime-agents': {
        selectedModelInputBudget: vi.fn(() => 64_000),
        modelLacksVision: vi.fn(async () => false)
      },
      'assignment-workers': {
        routeTaggedAssignmentWorkers: vi.fn(async () => null)
      },
      'turns-dispatch': {
        deliverWorkPrompt: vi.fn(
          async (
            _projectId: string,
            _threadId: string,
            _userMessage: AgentMessage,
            text: string,
            deliver: (text: string) => Promise<void>
          ) => {
            await deliver(text)
          }
        )
      },
      'utilities-tools': { hasInFlightTool: vi.fn(() => false) },
      utilities: { rearmSteerUtilities: vi.fn(async () => undefined) }
    }
  }
  return { host, confirmed, driver, userMessage }
}

describe('steerPrompt without an active session', () => {
  it('delivers the message as a regular send instead of rejecting', async () => {
    const { host, confirmed } = makeHost({
      getThread: async () => fakeThread({ sessionId: undefined })
    })
    const unit = new ChatEngineTurnsSteer(host as unknown as ChatEngine)

    const result = await unit.steerPrompt('project-1', 'thread-1', 'hello', [], 'message-1')

    expect(result).toBe(confirmed)
    expect(host.sendPrompt).toHaveBeenCalledTimes(1)
    expect(host.sendPrompt).toHaveBeenCalledWith(
      'project-1',
      'thread-1',
      SETTINGS,
      'hello',
      [],
      undefined,
      'message-1',
      undefined,
      undefined,
      undefined,
      'user',
      undefined,
      undefined
    )
  })

  it('keeps the read-only mode when the fallback starts the turn', async () => {
    const { host } = makeHost({
      getThread: async () => fakeThread({ sessionId: undefined })
    })
    const unit = new ChatEngineTurnsSteer(host as unknown as ChatEngine)

    await unit.steerPrompt(
      'project-1',
      'thread-1',
      'inspect only',
      [],
      'message-1',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    )

    expect(host.sendPrompt).toHaveBeenCalledWith(
      'project-1',
      'thread-1',
      { ...SETTINGS, planMode: true },
      'inspect only',
      [],
      undefined,
      'message-1',
      undefined,
      undefined,
      undefined,
      'user',
      undefined,
      undefined
    )
  })

  it('waits for an in-flight start, then steers into the session it binds', async () => {
    let currentThread = fakeThread({ sessionId: undefined })
    const driver = {
      name: 'fake',
      capabilities: { steering: true },
      steerPrompt: vi.fn(async () => undefined)
    } as unknown as HarnessDriver
    const { host } = makeHost({
      getThread: async () => currentThread,
      driver
    })
    let resolveStart!: () => void
    const startPending = new Promise<void>((resolve) => {
      resolveStart = resolve
    })
    const pendingStarts = new Set<Promise<void>>([startPending])
    host.state.pendingThreadSendStarts.set('project-1:thread-1', pendingStarts)
    const unit = new ChatEngineTurnsSteer(host as unknown as ChatEngine)

    const steered = unit.steerPrompt('project-1', 'thread-1', 'hello', [], 'message-1')
    await Promise.resolve()

    // The thread is still starting: neither read the stale row nor sent yet.
    expect(host.threadManager.getThread).not.toHaveBeenCalled()
    expect(host.sendPrompt).not.toHaveBeenCalled()

    // Simulate the start binding the thread session and leaving a live turn.
    currentThread = fakeThread({
      sessionId: 'session-1',
      sessionHarnessId: 'pi',
      sessionAccountId: 'account-1'
    })
    pendingStarts.delete(startPending)
    resolveStart()
    const result = await steered

    expect(host.threadManager.getThread).toHaveBeenCalledTimes(1)
    expect(host.sendPrompt).not.toHaveBeenCalled()
    expect(driver.steerPrompt).toHaveBeenCalledWith('/project', {
      sessionId: 'session-1',
      text: 'hello',
      attachments: [],
      userMessageId: 'message-1'
    })
    expect(result.id).toBe('message-1')
  })
})
