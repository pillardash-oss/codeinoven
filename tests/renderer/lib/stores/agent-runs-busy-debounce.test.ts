// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('$lib/ipc.svelte', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/ipc.svelte')>()
  return {
    ...actual,
    invoke: vi.fn(async () => []),
    subscribe: () => () => {},
    subscribeGuarded: () => () => {}
  }
})

vi.mock('$lib/stores/app-errors.svelte', () => ({ showToastError: () => undefined }))

const { agentRuns, RUN_PRESENTATION_DEBOUNCE_MS } = await import('$lib/stores/agent-runs.svelte')

const PROJECT = 'p1'
const THREAD = 't1'

beforeEach(() => {
  vi.useFakeTimers()
  agentRuns.clear(PROJECT, THREAD)
})

afterEach(() => {
  agentRuns.clear(PROJECT, THREAD)
  vi.useRealTimers()
})

describe('agent run presentation debounce', () => {
  it('never draws a working blip that settles before the debounce', () => {
    agentRuns.setBusy(PROJECT, THREAD, true, 'm1')
    expect(agentRuns.isBusy(PROJECT, THREAD)).toBe(true)
    expect(agentRuns.isVisiblyBusy(PROJECT, THREAD)).toBe(false)

    vi.advanceTimersByTime(RUN_PRESENTATION_DEBOUNCE_MS - 1)
    agentRuns.setIdle(PROJECT, THREAD)

    vi.advanceTimersByTime(RUN_PRESENTATION_DEBOUNCE_MS * 4)
    expect(agentRuns.isVisiblyBusy(PROJECT, THREAD)).toBe(false)
    expect(agentRuns.isConversationVisiblyBusy(PROJECT, THREAD)).toBe(false)
  })

  it('draws work that survives the debounce and holds it across a quick blip', () => {
    agentRuns.setBusy(PROJECT, THREAD, true, 'm1')
    vi.advanceTimersByTime(RUN_PRESENTATION_DEBOUNCE_MS)
    expect(agentRuns.isVisiblyBusy(PROJECT, THREAD)).toBe(true)
    expect(agentRuns.isConversationVisiblyBusy(PROJECT, THREAD)).toBe(true)

    agentRuns.setIdle(PROJECT, THREAD)
    expect(agentRuns.isVisiblyBusy(PROJECT, THREAD)).toBe(true)

    vi.advanceTimersByTime(RUN_PRESENTATION_DEBOUNCE_MS - 1)
    agentRuns.setBusy(PROJECT, THREAD, true, 'm1')
    vi.advanceTimersByTime(RUN_PRESENTATION_DEBOUNCE_MS * 2)
    expect(agentRuns.isVisiblyBusy(PROJECT, THREAD)).toBe(true)
  })

  it('clears the drawn working state after a real finish', () => {
    agentRuns.setBusy(PROJECT, THREAD, true, 'm1')
    vi.advanceTimersByTime(RUN_PRESENTATION_DEBOUNCE_MS)

    agentRuns.setIdle(PROJECT, THREAD)
    vi.advanceTimersByTime(RUN_PRESENTATION_DEBOUNCE_MS)

    expect(agentRuns.isVisiblyBusy(PROJECT, THREAD)).toBe(false)
    expect(agentRuns.activity(PROJECT, THREAD)).toBeNull()
  })
})
