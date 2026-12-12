import { invoke } from '$lib/ipc.svelte'
import { registerAppControlRevalidation } from '$lib/app-control/app-control-revalidation'
import type { HarnessAccount } from '$shared/types'
import { SvelteMap } from 'svelte/reactivity'

const ACCOUNT_CACHE_MS = 5 * 60 * 1000
const ACCOUNT_REFRESH_BATCH_SIZE = 4
/**
 * Coalescing window for the re-read that follows an invalidation. A sign-in
 * finalizes an account and invalidates, and one user gesture can hide, default
 * and reconnect in the same second; one read per burst answers all of them.
 */
const ACCOUNT_RESEED_COALESCE_MS = 150

interface CachedAccounts {
  accounts: HarnessAccount[]
  expiresAt: number
}

class HarnessAccountCache {
  private readonly cache = new SvelteMap<string, CachedAccounts>()
  private readonly inflight = new Map<string, Promise<HarnessAccount[]>>()
  private warmInflight: Promise<HarnessAccount[]> | null = null
  /** Harnesses waiting for the coalesced re-read an invalidation scheduled. */
  private readonly reseedPending = new Set<string>()
  private reseedTimer: ReturnType<typeof setTimeout> | null = null

  cached(harnessId: string): HarnessAccount[] | undefined {
    return this.cache.get(harnessId)?.accounts
  }

  list(harnessId: string, force = false): Promise<HarnessAccount[]> {
    const cached = this.cache.get(harnessId)
    if (!force && cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.accounts)
    const pending = this.inflight.get(harnessId)
    if (pending) return pending
    const request = invoke('providerAccounts:list', harnessId, force)
      .then((accounts) => {
        this.cache.set(harnessId, { accounts, expiresAt: Date.now() + ACCOUNT_CACHE_MS })
        return accounts
      })
      .finally(() => this.inflight.delete(harnessId))
    this.inflight.set(harnessId, request)
    return request
  }

  /** Seed every harness from the persisted registry in one inexpensive IPC read. */
  warm(): Promise<HarnessAccount[]> {
    if (this.warmInflight) return this.warmInflight
    const request = invoke('providerAccounts:list')
      .then((accounts) => {
        const harnessIds = new Set(accounts.map((account) => account.harnessId))
        for (const harnessId of harnessIds) {
          this.cache.set(harnessId, {
            accounts: accounts.filter((account) => account.harnessId === harnessId),
            expiresAt: Date.now() + ACCOUNT_CACHE_MS
          })
        }
        return accounts
      })
      .finally(() => {
        if (this.warmInflight === request) this.warmInflight = null
      })
    this.warmInflight = request
    return request
  }

  /** Mark an account as its harness's default for the provider and refresh
   *  the harness's cached list with the registry's response. */
  async setDefault(account: HarnessAccount): Promise<HarnessAccount[]> {
    const accounts = await invoke('providerAccounts:setDefault', account.id)
    this.cache.set(account.harnessId, { accounts, expiresAt: Date.now() + ACCOUNT_CACHE_MS })
    return accounts
  }

  /**
   * Make an account the harness's active credential. Best-effort by design: a
   * harness whose own store holds one credential has nothing to switch, and a
   * failed switch must not block the account selection that triggered it.
   */
  async activate(account: HarnessAccount): Promise<void> {
    await invoke('providerAccounts:activate', account.id)
  }

  /**
   * Hide an account from the pickers that offer one, or restore it.
   *
   * The registry answers with the updated row, so the cache swaps that entry in
   * place instead of invalidating: every picker reading the cached list drops or
   * regains the account immediately, and the rest of the list keeps its order.
   */
  async setHidden(account: HarnessAccount, hidden: boolean): Promise<HarnessAccount> {
    const updated = await invoke('providerAccounts:setAccountHidden', account.id, hidden)
    const cached = this.cache.get(account.harnessId)
    if (cached) {
      this.cache.set(account.harnessId, {
        accounts: cached.accounts.map((entry) => (entry.id === updated.id ? updated : entry)),
        expiresAt: cached.expiresAt
      })
    }
    return updated
  }

  /** Reconcile account registries whenever the matching model catalogs refresh. */
  async refreshHarnesses(harnessIds: Iterable<string>, force = false): Promise<void> {
    const targets = [...new Set(harnessIds)]
    for (let offset = 0; offset < targets.length; offset += ACCOUNT_REFRESH_BATCH_SIZE) {
      await Promise.all(
        targets
          .slice(offset, offset + ACCOUNT_REFRESH_BATCH_SIZE)
          .map((harnessId) => this.list(harnessId, force).catch(() => []))
      )
    }
  }

  /**
   * Drop the cached list and read it back on its own.
   *
   * Invalidating means the registry changed   an account was added, renamed,
   * hidden, made default or removed   not that the harness has no accounts. A
   * plain delete left every account picker reading an empty list until its own
   * open refetched, so the picker was the first to learn what the app already
   * knew. The affected harnesses are re-read in the background instead, and a
   * failed read simply leaves the cache cold for the next open, as before.
   */
  invalidate(harnessId?: string): void {
    const targets = harnessId ? [harnessId] : [...this.cache.keys()]
    if (harnessId) this.cache.delete(harnessId)
    else this.cache.clear()
    this.scheduleReseed(targets)
  }

  private scheduleReseed(harnessIds: readonly string[]): void {
    for (const harnessId of harnessIds) this.reseedPending.add(harnessId)
    if (this.reseedTimer !== null || this.reseedPending.size === 0) return
    this.reseedTimer = setTimeout(() => {
      this.reseedTimer = null
      const targets = [...this.reseedPending]
      this.reseedPending.clear()
      // Unforced: main reconciles a harness at most every 30s on its own, so a
      // burst of invalidations never turns into a burst of authentication probes.
      for (const harnessId of targets) void this.list(harnessId).catch(() => undefined)
    }, ACCOUNT_RESEED_COALESCE_MS)
  }
}

export const harnessAccountCache = new HarnessAccountCache()

// Accounts added, renamed, hidden or made default through app control wrote the
// registry in main. The cache is what every account picker reads, so it is told
// to re-ask rather than keeping the set and the default it read before.
registerAppControlRevalidation({
  channels: ['providerAccounts:'],
  refresh: () => harnessAccountCache.invalidate()
})
