import { describe, expect, it, vi } from 'vitest'
import type { HarnessAccount } from '$shared/types'

const invoke = vi.hoisted(() => vi.fn())

vi.mock('$lib/ipc.svelte', () => ({ invoke }))

const HARNESS = 'codex'

function account(id: string, label: string, harnessId = HARNESS): HarnessAccount {
  return {
    id,
    harnessId,
    providerId: 'openai',
    providerName: 'OpenAI',
    label,
    containerKind: 'managed',
    createdAt: 1,
    updatedAt: 1
  }
}

/** One `harnessAccountCache.list` request the mocked invoke answered. */
function listCalls(harnessId?: string): number {
  return invoke.mock.calls.filter(
    ([channel, target]) =>
      channel === 'providerAccounts:list' && (harnessId === undefined || target === harnessId)
  ).length
}

async function loadCache(): Promise<
  typeof import('$lib/stores/harness-accounts').harnessAccountCache
> {
  vi.resetModules()
  invoke.mockReset()
  const store = await import('$lib/stores/harness-accounts')
  return store.harnessAccountCache
}

describe('harness account cache   invalidation keeps pickers warm', () => {
  it('re-reads the invalidated harness instead of leaving an empty list', async () => {
    const harnessAccountCache = await loadCache()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'providerAccounts:list') return [account('codex.a', 'Work')]
      return undefined
    })

    await harnessAccountCache.list(HARNESS)
    expect(harnessAccountCache.cached(HARNESS)?.map((entry) => entry.label)).toEqual(['Work'])
    expect(listCalls(HARNESS)).toBe(1)

    // A sign-in finalized, an account was renamed or made default: the registry
    // changed, so the cached list is dropped and read back on its own.
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'providerAccounts:list') {
        return [account('codex.a', 'Work'), account('codex.b', 'Personal')]
      }
      return undefined
    })
    harnessAccountCache.invalidate(HARNESS)
    expect(harnessAccountCache.cached(HARNESS)).toBeUndefined()

    await vi.waitFor(() =>
      expect(harnessAccountCache.cached(HARNESS)?.map((entry) => entry.label)).toEqual([
        'Work',
        'Personal'
      ])
    )
    // The re-read is the cheap unforced list, never an authentication probe.
    expect(invoke).toHaveBeenLastCalledWith('providerAccounts:list', HARNESS, false)
  })

  it('leaves the cache cold when the re-read fails', async () => {
    const harnessAccountCache = await loadCache()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'providerAccounts:list') return [account('codex.a', 'Work')]
      return undefined
    })
    await harnessAccountCache.list(HARNESS)

    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'providerAccounts:list') throw new Error('main is restarting')
      return undefined
    })
    harnessAccountCache.invalidate(HARNESS)
    const callsAfterInvalidate = listCalls()

    await vi.waitFor(() => expect(listCalls()).toBeGreaterThan(callsAfterInvalidate))
    // No throw escaped, and the next open fetches for itself as before.
    expect(harnessAccountCache.cached(HARNESS)).toBeUndefined()
  })

  it('coalesces a burst of invalidations into one re-read per harness', async () => {
    const harnessAccountCache = await loadCache()
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'providerAccounts:list') return [account('codex.a', 'Work')]
      return undefined
    })
    await harnessAccountCache.list(HARNESS)
    const seededCalls = listCalls()

    harnessAccountCache.invalidate(HARNESS)
    harnessAccountCache.invalidate(HARNESS)
    harnessAccountCache.invalidate(HARNESS)

    await vi.waitFor(() => expect(listCalls()).toBe(seededCalls + 1))
    // The coalescing window closed; nothing else is queued behind it.
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(listCalls()).toBe(seededCalls + 1)
  })
})
