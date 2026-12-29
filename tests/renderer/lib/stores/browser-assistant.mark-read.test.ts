import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn())
const subscribe = vi.hoisted(() => vi.fn())

vi.mock('$lib/ipc.svelte', () => ({ invoke, subscribe, subscribeGuarded: subscribe }))
vi.mock('$lib/stores/app-errors.svelte', () => ({ reportError: vi.fn() }))

import { GLOBAL_BROWSER_PROJECT_ID } from '$shared/types'
import type { Thread } from '$shared/types'

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 'thread-1',
    projectId: GLOBAL_BROWSER_PROJECT_ID,
    providerId: 'pi',
    title: 'Agent',
    titleSource: 'default',
    status: 'completed',
    pinned: false,
    archived: false,
    read: false,
    createdAt: 1,
    updatedAt: 2,
    lastActivity: 2,
    workingDirectory: '',
    ...overrides
  } as Thread
}

type AssistantStore = (typeof import('$lib/stores/browser-assistant.svelte'))['browserAssistant']

async function freshStore(): Promise<AssistantStore> {
  vi.resetModules()
  const module = await import('$lib/stores/browser-assistant.svelte')
  return module.browserAssistant
}

beforeEach(() => {
  invoke.mockReset()
  subscribe.mockReset()
  subscribe.mockReturnValue(() => undefined)
})

describe('marking a browser assistant chat read', () => {
  it('flips the row locally and sends the durable mark-read once', async () => {
    const store = await freshStore()
    const row = thread()
    invoke.mockImplementation((channel: string) => {
      if (channel === 'thread:get') return Promise.resolve(row)
      if (channel === 'thread:markRead') return Promise.resolve({ ...row, read: true })
      return Promise.resolve(undefined)
    })

    await store.restoreChats([{ id: 'tab-1', assistantThreadIds: ['thread-1'] }])
    expect(store.chatForThread('thread-1')?.thread.read).toBe(false)

    store.markChatRead('thread-1')
    expect(store.chatForThread('thread-1')?.thread.read).toBe(true)
    expect(invoke).toHaveBeenCalledWith('thread:markRead', GLOBAL_BROWSER_PROJECT_ID, 'thread-1')

    // A second call for an already-read row is a no-op, so a render does not
    // race a second mark-read request.
    store.markChatRead('thread-1')
    expect(invoke.mock.calls.filter(([channel]) => channel === 'thread:markRead')).toHaveLength(1)
  })
})
