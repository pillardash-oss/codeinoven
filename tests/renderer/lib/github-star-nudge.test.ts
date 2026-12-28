// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const T0 = 1_700_000_000_000
const MINUTE = 60_000

type StoreModule = typeof import('$lib/stores/github-star-nudge.svelte')

async function freshStore(): Promise<{
  module: StoreModule
  store: InstanceType<StoreModule['GitHubStarNudgeStore']>
  dispose: () => void
}> {
  vi.resetModules()
  const module = await import('$lib/stores/github-star-nudge.svelte')
  const store = new module.GitHubStarNudgeStore()
  const dispose = store.init(T0)
  return { module, store, dispose }
}

beforeEach(() => {
  window.localStorage.clear()
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the GitHub star nudge', () => {
  it('opens after ten prompts and remembers the count across a restart', async () => {
    const { store, dispose } = await freshStore()
    for (let index = 0; index < 9; index += 1) {
      store.recordPrompt(T0 + index * 1000)
      expect(store.open).toBe(false)
    }
    store.recordPrompt(T0 + 9_000)
    expect(store.open).toBe(true)
    dispose()

    vi.resetModules()
    const next = await import('$lib/stores/github-star-nudge.svelte')
    const reloaded = new next.GitHubStarNudgeStore()
    expect(reloaded.promptCount).toBe(10)
    expect(reloaded.promptedMs).toBeGreaterThan(0)
  })

  it('opens after thirty minutes of prompted time and ignores idle app time', async () => {
    const idle = await freshStore()
    idle.store.recordPrompt(T0)
    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE)
    expect(idle.store.open).toBe(false)
    idle.dispose()

    window.localStorage.clear()
    vi.setSystemTime(T0)
    const active = await freshStore()
    active.store.recordPrompt(T0)
    for (let index = 0; index < 8; index += 1) {
      await vi.advanceTimersByTimeAsync(4 * MINUTE)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    }
    expect(active.store.promptedMs).toBe(active.module.STAR_NUDGE_PROMPTED_MS_TARGET)
    expect(active.store.open).toBe(true)
    active.dispose()
  })

  it('snoozes for two days on any non-star dismissal and asks again after', async () => {
    const { module, store, dispose } = await freshStore()
    for (let index = 0; index < 10; index += 1) store.recordPrompt(T0 + index)
    expect(store.open).toBe(true)

    store.remindLater(T0 + 100)
    expect(store.open).toBe(false)
    expect(store.remindAt).toBe(T0 + 100 + module.STAR_NUDGE_SNOOZE_MS)

    await vi.advanceTimersByTimeAsync(module.STAR_NUDGE_SNOOZE_MS - 10_000)
    expect(store.open).toBe(false)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(store.open).toBe(true)
    dispose()
  })

  it('never asks again after the user heads to GitHub to star', async () => {
    const { module, store, dispose } = await freshStore()
    for (let index = 0; index < 10; index += 1) store.recordPrompt(T0 + index)
    store.markStarred(T0 + 1_000)
    expect(store.open).toBe(false)
    expect(store.starredAt).toBe(T0 + 1_000)
    dispose()

    vi.resetModules()
    const next = await import('$lib/stores/github-star-nudge.svelte')
    const reloaded = new next.GitHubStarNudgeStore()
    const disposeNext = reloaded.init(T0 + 1_000)
    for (let index = 0; index < 20; index += 1) {
      reloaded.recordPrompt(T0 + index + module.STAR_NUDGE_SNOOZE_MS * 4)
    }
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    expect(reloaded.open).toBe(false)
    expect(reloaded.starredAt).toBe(T0 + 1_000)
    disposeNext()
  })
})
