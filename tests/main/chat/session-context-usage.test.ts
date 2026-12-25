import { describe, expect, it } from 'vitest'
import { ChatEngineTranscripts } from '../../../src/main/chat/chat-engine/chat-engine-transcripts'
import type { ChatEngine } from '../../../src/main/chat/chat-engine'

interface UsageHostOptions {
  storedSessionId?: string
  messages?: Array<Record<string, unknown>>
  openingClosedAt?: number
}

function transcripts(options: UsageHostOptions): ChatEngineTranscripts {
  const host = {
    threadManager: {
      getThread: async () => ({
        id: 'thread-1',
        contextUsage: {
          harnessId: 'pi',
          providerId: 'openai',
          sessionId: options.storedSessionId,
          contextUsed: 90_000,
          costUsd: 0,
          rateLimits: []
        }
      }),
      loadMessageRecords: async () => options.messages ?? []
    },
    checkpoints: {
      openedByViaWorker: async () =>
        options.openingClosedAt === undefined ? undefined : { closedAt: options.openingClosedAt }
    }
  }
  return new ChatEngineTranscripts(host as unknown as ChatEngine)
}

const oldAssistant = {
  role: 'assistant',
  providerId: 'openai',
  contextUsed: 90_000,
  createdAt: 100
}

describe('session-scoped context usage', () => {
  it('ignores the previous session snapshot and messages when judging a successor', async () => {
    const unit = transcripts({
      storedSessionId: 'session-old',
      messages: [oldAssistant],
      openingClosedAt: 200
    })
    expect(
      await unit.lastSessionContextUsed('project-1', 'thread-1', 'pi', 'openai', 'session-new')
    ).toBeUndefined()
  })

  it('counts an assistant message written inside the successor session', async () => {
    const unit = transcripts({
      storedSessionId: 'session-old',
      messages: [oldAssistant, { ...oldAssistant, contextUsed: 12_000, createdAt: 300 }],
      openingClosedAt: 200
    })
    expect(
      await unit.lastSessionContextUsed('project-1', 'thread-1', 'pi', 'openai', 'session-new')
    ).toBe(12_000)
  })

  it('trusts a snapshot that names the same session', async () => {
    const unit = transcripts({
      storedSessionId: 'session-new',
      messages: [],
      openingClosedAt: 200
    })
    expect(
      await unit.lastSessionContextUsed('project-1', 'thread-1', 'pi', 'openai', 'session-new')
    ).toBe(90_000)
  })
})
