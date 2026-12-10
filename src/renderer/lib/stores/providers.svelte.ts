import type { ProviderConnectionInfo } from '$shared/types'
import { invoke, subscribe } from '$lib/ipc.svelte'
import { providerCatalog } from '$lib/stores/provider-catalog.svelte'

/** Minimum time the checking state stays visible so feedback is perceptible. */
const MIN_CHECKING_MS = 900
/** Avoid remount churn when the same app-wide store already has a fresh result. */
const LOCAL_CHECK_TTL_MS = 60_000

/**
 * Reactive provider connection store — single source of truth for harness
 * availability across the renderer. Loading states are driven locally
 * (optimistic) so the UI always responds instantly; the main-process
 * broadcast acts as background sync for multi-window consistency.
 */
class ProviderStore {
  providers = $state.raw<ProviderConnectionInfo[]>([])
  initialized = $state(false)

  private unsubscribe: (() => void) | null = null
  /** Providers with an active local check — broadcasts won't clobber their spinner. */
  private pendingIds = new Set<string>()
  /** Previous statuses to detect provider availability changes. */
  private previousStatuses = new Map<string, ProviderConnectionInfo['status']>()
  private lastCheckedAt = 0
  private checkAllInFlight: Promise<void> | null = null

  /** Subscribe to main-process broadcasts and fetch the current snapshot. */
  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true

    this.unsubscribe = subscribe('providers:status', (...args: unknown[]) => {
      const payload = args[0]
      if (!Array.isArray(payload)) return
      const incoming = payload as ProviderConnectionInfo[]
      // A provider that became available (sign-in) or stopped being available
      // (sign-out) changes which models exist, so either edge invalidates the
      // model catalog cache. A first sighting only counts when it is available.
      // A row that vanished while available counts as a sign-out too.
      const nextStatuses = new Map(incoming.map((provider) => [provider.id, provider.status]))
      const ids = new Set([...this.previousStatuses.keys(), ...nextStatuses.keys()])
      for (const id of ids) {
        const previous = this.previousStatuses.get(id)
        const wasAvailable = previous === 'available'
        const isAvailable = nextStatuses.get(id) === 'available'
        if (wasAvailable !== isAvailable && (previous !== undefined || isAvailable)) {
          providerCatalog.invalidateAll()
          break
        }
      }
      // Track current statuses for future change detection.
      this.previousStatuses = nextStatuses
      // The broadcast is the authoritative set of rows: an ACP agent the user
      // just added arrives here first, and one they removed leaves here. Driving
      // the merge from `incoming` instead of from the local list is what makes
      // those two cases land, while a row with a local check in flight keeps its
      // own spinner state.
      const localById = new Map(this.providers.map((provider) => [provider.id, provider]))
      this.providers = incoming.map((remote) =>
        this.pendingIds.has(remote.id) ? (localById.get(remote.id) ?? remote) : remote
      )
    })

    try {
      const snapshot = await invoke('providers:getStatus')
      if (this.providers.length === 0) {
        this.providers = snapshot
      }
    } catch {
      // Main process not ready yet — broadcasts will populate once available.
    }
  }

  /** Ask the main process to re-probe all harnesses. */
  async checkAll(force = false): Promise<void> {
    if (!force && Date.now() - this.lastCheckedAt < LOCAL_CHECK_TTL_MS) return
    if (this.checkAllInFlight) return this.checkAllInFlight

    const check = this.runCheckAll(force)
    this.checkAllInFlight = check
    try {
      await check
    } finally {
      this.checkAllInFlight = null
    }
  }

  private async runCheckAll(force: boolean): Promise<void> {
    const startedAt = Date.now()
    for (const p of this.providers) this.pendingIds.add(p.id)
    this.providers = this.providers.map((p) => ({
      ...p,
      status: 'checking' as const,
      detail: undefined
    }))

    let results: ProviderConnectionInfo[]
    try {
      results = await invoke('providers:checkAll', force)
    } catch {
      results = this.providers.map((p) => ({
        ...p,
        status: 'error' as const,
        detail: 'IPC call failed'
      }))
    }
    await this.settle(startedAt, results)
    this.lastCheckedAt = Date.now()
  }

  /** Re-probe a single harness by id. */
  async checkOne(id: string): Promise<void> {
    const startedAt = Date.now()
    this.pendingIds.add(id)
    this.providers = this.providers.map((p) =>
      p.id === id ? { ...p, status: 'checking' as const, detail: undefined } : p
    )

    let result: ProviderConnectionInfo | null
    try {
      result = await invoke('providers:check', id)
    } catch {
      result = null
    }

    const final = result ?? {
      ...(this.providers.find((p) => p.id === id) as ProviderConnectionInfo),
      status: 'error' as const,
      detail: 'Check failed — IPC unavailable'
    }
    await this.settle(startedAt, [final])
  }

  get availableCount(): number {
    return this.providers.filter((p) => p.status === 'available').length
  }

  /** True when a harness can take provider credentials right now. */
  canAddProvider(provider: ProviderConnectionInfo): boolean {
    return provider.integration === 'ready' && provider.status === 'available'
  }

  /**
   * Harnesses whose drivers consume custom base-URL providers, per their
   * manifest. The custom provider list and its editor both scope to these.
   */
  get baseUrlHarnesses(): ProviderConnectionInfo[] {
    return this.providers.filter(
      (provider) =>
        provider.integration === 'ready' &&
        provider.enabled !== false &&
        // ACP agents own their endpoint; they still belong in this list because
        // a custom provider can be scoped to the harness the user added.
        (provider.supportsCustomProviders || provider.transport === 'acp')
    )
  }

  get checkingCount(): number {
    return this.providers.filter((p) => p.status === 'checking').length
  }

  get totalCount(): number {
    return this.providers.length
  }

  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.initialized = false
    this.pendingIds.clear()
    this.lastCheckedAt = 0
    this.checkAllInFlight = null
  }

  /** Hold the checking state for a minimum duration, then apply results. */
  private async settle(startedAt: number, results: ProviderConnectionInfo[]): Promise<void> {
    const remaining = MIN_CHECKING_MS - (Date.now() - startedAt)
    if (remaining > 0) {
      await new Promise((resolve) => setTimeout(resolve, remaining))
    }
    const resultsById = new Map(results.map((result) => [result.id, result]))
    const merged = this.providers.map((p) => resultsById.get(p.id) ?? p)
    // A check can also report a row this window has never seen (a harness the
    // user just added), so anything new is appended rather than dropped.
    const known = new Set(merged.map((provider) => provider.id))
    for (const result of results) {
      if (!known.has(result.id)) merged.push(result)
    }
    this.providers = merged
    for (const r of results) this.pendingIds.delete(r.id)
  }
}

export const providerStore = new ProviderStore()
