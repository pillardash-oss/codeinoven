import { describe, expect, it, vi } from 'vitest'
import { ChatEngineAssistantAuthoring } from '../../../src/main/chat/chat-engine/chat-engine-assistant-authoring'
import type { ChatEngine } from '../../../src/main/chat/chat-engine'
import type { SessionInfo } from '../../../src/main/chat/chat-engine/chat-engine-types'
import type {
  AgentProviderIssue,
  AssistantAgents,
  Thread,
  ThreadSettings
} from '../../../src/lib/types'

const originalSettings: ThreadSettings = {
  harnessId: 'pi',
  providerId: 'opencode-go',
  modelId: 'deepseek-v4.1-flash',
  thinkingLevel: 'low',
  permissionLevel: 'auto_review',
  inferenceMode: 'normal',
  accountId: 'account-pi'
}

const agents: AssistantAgents = {
  primary: {
    harnessId: 'pi',
    providerId: 'opencode-go',
    modelId: 'deepseek-v4.1-flash'
  },
  fallbacks: [
    { harnessId: 'opencode', providerId: 'opencode', modelId: 'big-pickle' },
    { harnessId: 'antigravity', providerId: 'google', modelId: 'gemini-helium' }
  ]
}

const info: SessionInfo = {
  sessionId: 'sess-1',
  projectId: 'assistant',
  threadId: 'thread-1',
  projectPath: '/assistant',
  permissionLevel: 'auto_review',
  driverId: 'pi'
}

const issue: AgentProviderIssue = {
  kind: 'rate_limit',
  message: '429: rate limit exceeded',
  harnessId: 'pi',
  retryable: true
}

function fallbackHarness(
  outcome: 'dispatched' | 'busy' | 'refused',
  scheduledRun: boolean
): {
  unit: ChatEngineAssistantAuthoring
  updates: ThreadSettings[]
  resume: ReturnType<typeof vi.fn>
  thread: () => Thread
} {
  let thread: Thread = {
    id: 'thread-1',
    projectId: 'assistant',
    providerId: 'pi',
    title: 'Research task',
    titleSource: 'manual',
    status: 'executing',
    pinned: false,
    archived: false,
    read: true,
    settings: originalSettings,
    sessionId: 'sess-1',
    sessionHarnessId: 'pi',
    assistantId: 'assistant-1',
    ...(scheduledRun ? { assistantScheduledRun: true } : {}),
    createdAt: 1,
    updatedAt: 1,
    lastActivity: 1,
    workingDirectory: ''
  }
  const updates: ThreadSettings[] = []
  const resume = vi.fn(async () => outcome)
  const host = {
    state: {
      assistantAgentsResolver: async () => agents,
      assistantFallbackResumes: new Set<string>()
    },
    threadManager: {
      getThread: async () => thread,
      updateSettings: async (_projectId: string, _threadId: string, settings: ThreadSettings) => {
        updates.push(settings)
        thread = { ...thread, settings }
        return thread
      }
    },
    units: {
      'thread-lifecycle': {
        resumeAssistantFallback: resume
      }
    }
  } as unknown as ChatEngine
  return {
    unit: new ChatEngineAssistantAuthoring(host),
    updates,
    resume,
    thread: () => thread
  }
}

async function settleFallback(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe('assistant model fallback scope', () => {
  it('never moves a thread the user started onto an assistant fallback model', async () => {
    const harness = fallbackHarness('dispatched', false)

    expect(await harness.unit.tryAssistantModelFallback(info, 'sess-1', issue)).toBe(false)
    await settleFallback()

    expect(harness.updates).toHaveLength(0)
    expect(harness.resume).not.toHaveBeenCalled()
    expect(harness.thread().settings?.harnessId).toBe('pi')
  })

  it('restores the original model when every scheduled-run fallback fails to dispatch', async () => {
    const harness = fallbackHarness('refused', true)

    expect(await harness.unit.tryAssistantModelFallback(info, 'sess-1', issue)).toBe(true)
    await settleFallback()

    expect(harness.resume).toHaveBeenCalledTimes(2)
    expect(harness.updates.map((entry) => entry.harnessId)).toEqual([
      'opencode',
      'antigravity',
      'pi'
    ])
    expect(harness.thread().settings).toEqual(originalSettings)
  })

  it('stops on a busy live session and puts the original model back', async () => {
    const harness = fallbackHarness('busy', true)

    expect(await harness.unit.tryAssistantModelFallback(info, 'sess-1', issue)).toBe(true)
    await settleFallback()

    expect(harness.resume).toHaveBeenCalledTimes(1)
    expect(harness.updates.map((entry) => entry.harnessId)).toEqual(['opencode', 'pi'])
    expect(harness.thread().settings).toEqual(originalSettings)
  })
})
