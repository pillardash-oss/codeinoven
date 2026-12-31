import { describe, expect, it, vi } from 'vitest'
import { ChatEngineRuntimeConnectivity } from '../../../src/main/chat/chat-engine/chat-engine-runtime-connectivity'
import type { ChatEngine } from '../../../src/main/chat/chat-engine'
import type { AgentProviderIssue } from '../../../src/lib/types'

const sessionId = 'sess-1'
const threadId = 'thread-1'
const projectId = 'assistant'

function transientIssue(): AgentProviderIssue {
  return {
    kind: 'rate_limit',
    message:
      '429: {"type":"rate_limit_error","message":"Rate limit exceeded. Please try again later."}',
    harnessId: 'pi',
    retryable: true
  }
}

function connectivity(options: {
  reserve: { attempt: number; retryAt: number } | undefined
  fallback: boolean
}): {
  unit: ChatEngineRuntimeConnectivity
  fallback: ReturnType<typeof vi.fn>
  track: ReturnType<typeof vi.fn>
  clearCooldown: ReturnType<typeof vi.fn>
  setStatus: ReturnType<typeof vi.fn>
} {
  const fallback = vi.fn(async () => options.fallback)
  const track = vi.fn(async () => true)
  const clearCooldown = vi.fn()
  const setStatus = vi.fn(async () => undefined)
  const host = {
    state: {
      retryScheduler: {
        reserveRateLimitCooldown: vi.fn(() => options.reserve),
        clearRateLimitCooldown: clearCooldown,
        track,
        clear: vi.fn()
      },
      childSessionOwners: new Map()
    },
    sessionRegistry: new Map([
      [
        sessionId,
        {
          sessionId,
          projectId,
          threadId,
          projectPath: '/assistant',
          permissionLevel: 'auto_review',
          driverId: 'pi'
        }
      ]
    ]),
    sessionStatuses: new Map(),
    threadManager: {
      wasStoppedByUser: vi.fn(async () => false),
      setStatus
    },
    units: {
      'assistant-authoring': { tryAssistantModelFallback: fallback },
      'turns-dispatch': {
        driverForRuntime: () => ({ id: 'pi' }),
        deriveUsageResetRetryAt: async () => undefined
      }
    },
    broadcast: vi.fn()
  } as unknown as ChatEngine
  return {
    unit: new ChatEngineRuntimeConnectivity(host),
    fallback,
    track,
    clearCooldown,
    setStatus
  }
}

describe('assistant fallback retry order', () => {
  it('retries a transient rate limit on the same model before falling back', async () => {
    const retryAt = Date.now() + 1_000
    const harness = connectivity({ reserve: { attempt: 1, retryAt }, fallback: true })

    expect(await harness.unit.scheduleAutomaticRetry(sessionId, transientIssue())).toBe('scheduled')
    expect(harness.fallback).not.toHaveBeenCalled()
    expect(harness.track).toHaveBeenCalledTimes(1)
    expect(harness.track.mock.calls[0]?.[0]).toMatchObject({
      sessionId,
      threadId,
      retryAt,
      retryCooldown: true,
      cooldownAttempt: 1
    })
  })

  it('falls back only after the same-model rate-limit cooldown is exhausted', async () => {
    const harness = connectivity({ reserve: undefined, fallback: true })

    expect(await harness.unit.scheduleAutomaticRetry(sessionId, transientIssue())).toBe('scheduled')
    expect(harness.fallback).toHaveBeenCalledTimes(1)
    expect(harness.clearCooldown).toHaveBeenCalledWith(threadId)
    expect(harness.setStatus).not.toHaveBeenCalledWith(
      projectId,
      threadId,
      'failed',
      expect.anything()
    )
  })
})
