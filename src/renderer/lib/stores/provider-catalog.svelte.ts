/// <reference types="vite/client" />

import type { AgentEvent, BaseUrlProvider, ProviderCatalog } from '$shared/types'
import { SvelteMap, SvelteSet } from 'svelte/reactivity'
import { invoke, subscribe } from '$lib/ipc.svelte'
import { APP_SLUG } from '$shared/brand'
import { modelPropertiesAreAccountScoped } from '$shared/model-runtime-settings'
import { harnessAccountCache } from '$lib/stores/harness-accounts'

/**
 * Per-project provider catalog cache (stale-while-revalidate) with optional
 * start-up hydration controls.
 *
 * `agent:refreshProviderCatalog` pings every harness driver, which can take
 * seconds on a cold project and (for Cline) hits the network. At app start
 * every attached project is seeded from its persisted snapshot (instant render)
 * and then force-hydrated in the background so live harness data replaces the
 * snapshot before the picker is ever opened. Pickers consume `cached()` — the
 * sole consumer — instantly; `refresh()` reuses fresh copies within a TTL and
 * revalidates when the copy is stale or a previous attempt failed. Failures
 * keep the stale entry and are retried in the background with backoff, and a
 * background staleness sweep re-hydrates caches on their own once they outlive
 * the TTL — the picker is never the first contact with the harnesses. Any
 * number of concurrent refreshes for the same project share one request.
 *
 * A synchronous localStorage mirror of each project's last-known catalog is
 * also kept so the model picker and context meter render the selected model
 * the moment a thread mounts — before the async snapshot IPC resolves. Mirror
 * entries never count as fresh, so live revalidation is never suppressed.
 */
/** Fresh catalog is reused within this window instead of re-fetching drivers. */
const CATALOG_FRESH_TTL_MS = 24 * 60 * 60 * 1000
/**
 * Picker-interaction freshness window. Model pickers revalidate on every open;
 * within this short window the cached copy is reused so opening the picker
 * never pings harnesses, but after 5 minutes the open triggers a background
 * revalidation — keeping the visible list from going stale for long sessions.
 */
const CATALOG_PICKER_TTL_MS = 5 * 60 * 1000
/** Base backoff for background retries of a failed hydration (doubles per try). */
const RETRY_BASE_DELAY_MS = 20 * 1000
/** Cap for the exponential retry backoff. */
const RETRY_MAX_DELAY_MS = 5 * 60 * 1000
/** Minimum pause before a picker-open revalidation can re-probe a failing harness. */
const RETRY_MIN_INTERVAL_MS = 20 * 1000
/**
 * Coalescing window for the re-warm that follows an invalidation. Availability,
 * a sign-in, a hidden provider and a saved custom provider can all land in the
 * same second, and each one invalidates: one probe round per burst is enough.
 */
const REWARM_COALESCE_MS = 150
/** localStorage key under which the last-known catalogs are mirrored. */
const CATALOG_MIRROR_KEY = `${APP_SLUG}.providerCatalog.mirror.v2`

import { mergeProviderCatalogEntries } from '$lib/provider-catalog-merge'

export { mergeProviderCatalogEntries }

function sameParts(previous: readonly unknown[], next: readonly unknown[]): boolean {
  if (previous.length !== next.length) return false
  for (let index = 0; index < next.length; index++) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

class ProviderCatalogStore {
  private cache = new SvelteMap<string, ProviderCatalog[]>()
  /**
   * Projects whose cache entry was validated this session — snapshot-seeded via
   * `init`, probed, or received through a `providerCatalog.updated` broadcast.
   * Mirror-seeded entries for projects outside this set are unvalidated relics
   * (they can predate harness-side catalog changes, e.g. the connected-provider
   * filter) and must never reach `allCached`'s cross-project union.
   */
  private knownProjects = new SvelteSet<string>()
  private customOverrides = new SvelteMap<string, BaseUrlProvider | null>()
  /** The inputs `allCached` last answered for, and the union it produced. */
  private unionParts: unknown[] | null = null
  private union: ProviderCatalog[] | null = null
  private refreshedAt = new Map<string, number>()
  /** When the last hydration attempt for a project failed. */
  private failedAt = new Map<string, number>()
  /** Consecutive failed attempts per project, for exponential backoff. */
  private retryAttempts = new Map<string, number>()
  private inflight = new Map<string, Promise<ProviderCatalog[]>>()
  private contextReads = new Map<string, Promise<void>>()
  private contextReadAt = new Map<string, number>()
  private contextMetadata = new SvelteMap<
    string,
    Pick<ProviderCatalog['models'][number], 'contextWindow' | 'contextWindows'>
  >()

  /** Projects with a driver probe currently in flight, for picker spinners. */
  private refreshingProjects = new SvelteSet<string>()
  /** Projects whose in-flight probe already includes the upstream catalog
   *  refresh, so a repeated explicit refresh shares it instead of repeating the
   *  network pass. */
  private upstreamRefreshes = new Set<string>()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retrySweeping = false
  /** Projects waiting for the coalesced re-warm an invalidation scheduled. */
  private readonly rewarmPending = new Set<string>()
  private rewarmTimer: ReturnType<typeof setTimeout> | null = null
  /** Bumped by every invalidation, so a probe that started before it cannot
   *  write an answer the invalidation already rejected. */
  private invalidationEpoch = 0
  /** Timer for the background staleness sweep (re-hydrates stale caches alone). */
  private stalenessTimer: ReturnType<typeof setTimeout> | null = null
  private stalenessSweeping = false

  constructor() {
    // Seed from the last-known catalog mirror so a thread's selected model and
    // context window render immediately on restart, before the snapshot IPC.
    this.loadMirror()
    // A driver enriched its catalog in the background (e.g. Cline's remote
    // list landed) — absorb the pushed catalogs so open pickers refresh live
    // instead of waiting for a re-open or the next fetch.
    subscribe('agent:event', (...args: unknown[]) => {
      const event = args[0] as AgentEvent | undefined
      if (event?.type === 'providerCatalog.updated') {
        this.cache.set(event.projectId, event.catalogs)
        void harnessAccountCache.refreshHarnesses(
          event.catalogs.map((catalog) => catalog.harnessId)
        )
        this.knownProjects.add(event.projectId)
        this.refreshedAt.set(event.projectId, Date.now())
        this.failedAt.delete(event.projectId)
        this.retryAttempts.delete(event.projectId)
        this.persistMirror()
        this.scheduleStalenessSweep()
      }
    })
  }

  /**
   * Seed every project's catalog from disk. Startup never contacts harnesses.
   */
  async init(projectIds: string[], options: { refresh?: boolean } = {}): Promise<void> {
    const refresh = options.refresh ?? true
    const targets = [...new Set(projectIds)]
    // Account labels and container identities are persisted beside the catalog.
    // Hydrate them in one local read so a model switch can render its account
    // segment immediately, before any harness authentication probe completes.
    void harnessAccountCache.warm().catch(() => {
      // The live per-harness refresh below remains the fallback.
    })
    // Mirror-seeded entries for projects this session has not validated are
    // unvalidated relics: `init` only runs for the active project (plus inbox),
    // so a stale entry for any other project would otherwise sit in the cache
    // forever — never revalidated (mirror entries carry no refreshedAt), never
    // pruned, and unioned into every picker via `allCached`. Drop them here and
    // rewrite the mirror so relics cannot resurrect across restarts.
    for (const projectId of targets) this.knownProjects.add(projectId)
    for (const projectId of [...this.cache.keys()]) {
      if (!this.knownProjects.has(projectId)) this.cache.delete(projectId)
    }
    await Promise.all(
      targets.map(async (projectId) => {
        try {
          const persisted = await invoke('agent:listProviderSnapshot', projectId)
          if (persisted.length > 0) {
            this.cache.set(projectId, persisted)
            this.refreshedAt.set(projectId, Date.now())
          } else {
            this.cache.delete(projectId)
            this.refreshedAt.delete(projectId)
          }
        } catch {
          // Snapshot unavailable — leave the cache empty; the eager warm
          // refresh below populates it.
        }
      })
    )
    // Keep the local mirror current so the next launch renders instantly.
    this.persistMirror()
    if (refresh) {
      // Hydrate every project in the background so live harness data replaces
      // the snapshot — and projects with no snapshot are populated — before the
      // model picker is ever opened. Forced so a fresh snapshot is never trusted
      // over a driver probe. Concurrent projects share one main-side discovery.
      for (const projectId of targets) void this.refresh(projectId, true)
    }
    // Re-arm the staleness sweep so caches never outlive their TTL silently.
    this.scheduleStalenessSweep()
  }

  /** Seed the cache synchronously from the last-known catalog mirror. */
  private loadMirror(): void {
    if (typeof window === 'undefined') return
    try {
      const raw = window.localStorage.getItem(CATALOG_MIRROR_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw) as Record<string, ProviderCatalog[]>
      for (const [projectId, catalogs] of Object.entries(parsed)) {
        if (!Array.isArray(catalogs) || catalogs.length === 0) continue
        this.cache.set(projectId, catalogs)
        // Deliberately no refreshedAt: the mirror only bridges the async
        // fetch; init() and picker-open revalidation still contact the drivers.
      }
    } catch {
      // Mirror corrupt or storage unavailable — non-fatal.
    }
  }

  /** Mirror the last-known catalogs for an instantly warm next launch. */
  private persistMirror(): void {
    if (typeof window === 'undefined') return
    try {
      const snapshot: Record<string, ProviderCatalog[]> = {}
      for (const [projectId, catalogs] of this.cache) snapshot[projectId] = catalogs
      window.localStorage.setItem(CATALOG_MIRROR_KEY, JSON.stringify(snapshot))
    } catch {
      // Quota exceeded or storage unavailable — the mirror is only a speed
      // bridge; the disk snapshot in main still backs every launch.
    }
  }

  /** Last known catalog for the project, or undefined before the first fetch. */
  cached(projectId: string): ProviderCatalog[] | undefined {
    const catalogs = this.cache.get(projectId)
    return catalogs ? this.applyCustomOverrides(catalogs) : undefined
  }

  modelContext(
    projectId: string,
    harnessId: string,
    providerId: string,
    modelId: string,
    accountId?: string
  ): Pick<ProviderCatalog['models'][number], 'contextWindow' | 'contextWindows'> | undefined {
    return this.contextMetadata.get(
      JSON.stringify([projectId, harnessId, providerId, modelId, accountId])
    )
  }

  /**
   * Read the account's own properties for one model.
   *
   * The answer is kept per account and never written into the shared catalog:
   * Codex states different windows for the same model slug per account, so
   * publishing one account's numbers would hand them to every other account.
   * `maxAgeMs` is the freshness the caller needs (a menu the user just opened
   * wants a fresh read; a thread mounting wants the cheap cached answer).
   */
  refreshModelContext(
    projectId: string,
    harnessId: string,
    providerId: string,
    modelId: string,
    accountId?: string,
    maxAgeMs = RETRY_MIN_INTERVAL_MS
  ): Promise<void> {
    if (!modelPropertiesAreAccountScoped(harnessId, providerId) || !modelId)
      return Promise.resolve()
    const key = JSON.stringify([projectId, harnessId, providerId, modelId, accountId])
    const pending = this.contextReads.get(key)
    if (pending) return pending
    const readAt = this.contextReadAt.get(key)
    if (readAt !== undefined && Date.now() - readAt < maxAgeMs) return Promise.resolve()
    const request = invoke(
      'agent:refreshModelContext',
      projectId,
      harnessId,
      providerId,
      modelId,
      accountId
    )
      .then((metadata) => {
        // A model the account does not describe keeps whatever was known: an
        // empty answer must not erase windows another read already reported.
        this.contextReadAt.set(key, Date.now())
        if (!metadata) return
        this.contextMetadata.set(key, metadata)
      })
      .catch(() => {
        // Keep the last known options; retry on the next user interaction.
      })
      .finally(() => this.contextReads.delete(key))
    this.contextReads.set(key, request)
    return request
  }

  /** True while a driver probe for the project is in flight (spinner state). */
  refreshing(projectId: string): boolean {
    return this.refreshingProjects.has(projectId)
  }

  /**
   * Deduped union of every currently cached project catalog. Used to resolve
   * global favorites / recently-used models that may not exist in the current
   * thread's project catalog (cold projects, driver availability differences).
   * Only validated projects contribute — a mirror-seeded entry for a project
   * this session never initialized is unvalidated relic data that must not
   * leak into pickers through this union.
   */
  allCached(): ProviderCatalog[] {
    // The union is read by both pickers and the composer inside derived values,
    // so it re-evaluates whenever a thread switch touches them. The answer only
    // changes when one of the per-project catalog lists, the set of validated
    // projects, or the custom overrides changes - all of which are replaced, never
    // mutated - so those references are compared and the last union is reused.
    // Without this the merge ran again over identical inputs on every switch.
    const parts: unknown[] = []
    const catalogs: ProviderCatalog[] = []
    for (const [projectId, projectCatalogs] of this.cache) {
      if (!this.knownProjects.has(projectId)) continue
      parts.push(projectId, projectCatalogs)
      catalogs.push(...projectCatalogs)
    }
    for (const [key, provider] of this.customOverrides) parts.push(key, provider)
    if (this.unionParts !== null && sameParts(this.unionParts, parts) && this.union !== null) {
      return this.union
    }
    const union = this.applyCustomOverrides(mergeProviderCatalogEntries(catalogs))
    this.unionParts = parts
    this.union = union
    return union
  }

  /**
   * Fetch the catalog and update the cache; failures keep the stale entry.
   * Contacts the harnesses when the cached copy is missing or stale, or when
   * the previous attempt failed (so the model picker — the sole consumer —
   * reuses fresh data instead of pinging every driver on each open, while a
   * failed hydration is never trusted beyond a short backoff).
   */
  refresh(projectId: string, force = false): Promise<ProviderCatalog[]> {
    return this.run(projectId, force, false)
  }

  /**
   * Explicit user-triggered refresh (the model picker's refresh button): force
   * every harness to re-fetch its own model catalog from upstream before the
   * probe, then re-probe. That upstream pass costs a network round trip per
   * provider, so nothing else pays for it — picker opens, TTL sweeps and
   * retries all go through `refresh()` and stay on the harness's own store.
   */
  refreshFromUpstream(projectId: string): Promise<ProviderCatalog[]> {
    return this.run(projectId, true, true)
  }

  private run(
    projectId: string,
    force: boolean,
    refreshModelCatalogs: boolean
  ): Promise<ProviderCatalog[]> {
    const existing = this.cache.get(projectId)
    const lastFetched = this.refreshedAt.get(projectId)
    const lastFailed = this.failedAt.get(projectId)
    if (!force && existing && lastFetched) {
      // A snapshot that failed to hydrate is revalidated on the next picker
      // open once the backoff elapses — never silently served forever.
      const failureFresh =
        lastFailed !== undefined && Date.now() - lastFailed < RETRY_MIN_INTERVAL_MS
      if (failureFresh) return Promise.resolve(this.applyCustomOverrides(existing))
      if (Date.now() - lastFetched < CATALOG_PICKER_TTL_MS) {
        return Promise.resolve(this.applyCustomOverrides(existing))
      }
      // Older than the picker window but inside the long TTL: revalidate in
      // the background and serve the cached copy immediately so the picker
      // opens without waiting on harness probes.
      if (Date.now() - lastFetched < CATALOG_FRESH_TTL_MS) {
        this.revalidateInBackground(projectId)
        return Promise.resolve(this.applyCustomOverrides(existing))
      }
    }
    const pending = this.inflight.get(projectId)
    // A probe already in flight started before the upstream refresh, so an
    // explicit user refresh waits for it and probes again instead of sharing a
    // result that predates the refresh. Ordinary callers share the probe, and
    // so does an explicit refresh that finds its own upstream pass running.
    if (pending && (!refreshModelCatalogs || this.upstreamRefreshes.has(projectId))) return pending
    if (refreshModelCatalogs) this.upstreamRefreshes.add(projectId)
    const request = (pending ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.probe(projectId, refreshModelCatalogs))
      .then(() => this.cached(projectId) ?? [])
    this.inflight.set(projectId, request)
    this.refreshingProjects.add(projectId)
    const release = (): void => {
      if (this.inflight.get(projectId) === request) {
        this.inflight.delete(projectId)
        this.refreshingProjects.delete(projectId)
      }
      if (refreshModelCatalogs) this.upstreamRefreshes.delete(projectId)
    }
    void request.then(release, release)
    return request
  }

  /**
   * Background revalidation for a cached-but-aging catalog: probe the
   * harnesses without blocking the caller. Deduped by the inflight map, so
   * rapid picker opens share one probe.
   */
  private revalidateInBackground(projectId: string): void {
    void this.refresh(projectId, true).catch(() => {
      // probe() already records the failure and schedules retries.
    })
  }

  /**
   * One driver-probing round-trip. Success replaces the cache and clears the
   * failure state; failure records the timestamp and schedules a background
   * retry so a transient start-up hiccup recovers without user action.
   */
  private async probe(projectId: string, refreshModelCatalogs = false): Promise<void> {
    const epoch = this.invalidationEpoch
    try {
      const cachedHarnessIds = (this.cache.get(projectId) ?? []).map((catalog) => catalog.harnessId)
      // Keep account discovery on the same refresh lifecycle as model discovery.
      // It runs independently so a slow authentication probe never delays the
      // model catalog or the main thread.
      void harnessAccountCache.refreshHarnesses(cachedHarnessIds, refreshModelCatalogs)
      const catalogs = await invoke('agent:refreshProviderCatalog', projectId, {
        force: true,
        refreshModelCatalogs
      })
      // An invalidation landed while this probe ran, so its answer describes the
      // state the invalidation already rejected. Writing it would repopulate the
      // cache with the exact data the invalidation was about, and the re-warm it
      // scheduled is the probe that should answer.
      if (epoch !== this.invalidationEpoch) return
      this.cache.set(projectId, catalogs)
      void harnessAccountCache.refreshHarnesses(
        catalogs.map((catalog) => catalog.harnessId),
        refreshModelCatalogs
      )
      this.knownProjects.add(projectId)
      this.refreshedAt.set(projectId, Date.now())
      this.failedAt.delete(projectId)
      this.retryAttempts.delete(projectId)
      this.persistMirror()
      this.scheduleStalenessSweep()
    } catch {
      this.failedAt.set(projectId, Date.now())
      this.scheduleRetrySweep()
    }
  }

  /**
   * Retry every project whose last hydration failed, once the exponential
   * backoff for each elapses. Re-arms itself until nothing is left failing.
   */
  private scheduleRetrySweep(): void {
    if (this.retryTimer !== null || this.retrySweeping) return
    const failed = [...this.failedAt.keys()]
    if (failed.length === 0) return
    const nextDue = Math.min(
      ...failed.map((projectId) => {
        const lastFailed = this.failedAt.get(projectId) ?? 0
        const attempts = this.retryAttempts.get(projectId) ?? 0
        return lastFailed + Math.min(RETRY_BASE_DELAY_MS * 2 ** attempts, RETRY_MAX_DELAY_MS)
      })
    )
    const delay = Math.max(0, nextDue - Date.now())
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.runRetrySweep()
    }, delay)
  }

  private async runRetrySweep(): Promise<void> {
    if (this.retrySweeping) return
    this.retrySweeping = true
    try {
      const targets = [...this.failedAt.keys()]
      for (const projectId of targets) {
        const attempts = (this.retryAttempts.get(projectId) ?? 0) + 1
        this.retryAttempts.set(projectId, attempts)
      }
      await Promise.all(targets.map((projectId) => this.refresh(projectId, true)))
    } finally {
      this.retrySweeping = false
      // Re-arm for any project that failed again on this round.
      this.scheduleRetrySweep()
    }
  }

  /**
   * Re-hydrate a project's catalog on its own once its cache outlives the
   * freshness window, so the model list is already fresh the next time the
   * picker opens — no user action required. Arms the timer to the earliest
   * future expiry (new entries always expire later than any currently armed
   * due, so no rescheduling is needed while a timer is pending) and re-arms
   * after each sweep. A failed probe falls through to the failure-retry sweep,
   * and an already-stale entry that stays stale is left for that backoff path
   * rather than looping here.
   */
  private scheduleStalenessSweep(): void {
    if (this.stalenessTimer !== null || this.stalenessSweeping) return
    const now = Date.now()
    let nextDue: number | null = null
    for (const fetchedAt of this.refreshedAt.values()) {
      const due = fetchedAt + CATALOG_FRESH_TTL_MS
      if (due > now && (nextDue === null || due < nextDue)) nextDue = due
    }
    if (nextDue === null) return
    this.stalenessTimer = setTimeout(() => {
      this.stalenessTimer = null
      void this.runStalenessSweep()
    }, nextDue - now)
  }

  private async runStalenessSweep(): Promise<void> {
    if (this.stalenessSweeping) return
    this.stalenessSweeping = true
    try {
      const stale = [...this.refreshedAt.keys()].filter((projectId) => {
        const fetchedAt = this.refreshedAt.get(projectId) ?? 0
        return Date.now() - fetchedAt >= CATALOG_FRESH_TTL_MS
      })
      if (stale.length > 0) {
        await Promise.all(stale.map((projectId) => this.refresh(projectId, true)))
      }
    } finally {
      this.stalenessSweeping = false
      // Re-arm for the next expiry.
      this.scheduleStalenessSweep()
    }
  }

  /**
   * Warm one project's catalog without waiting on it.
   *
   * Called from a surface that is about to render models   the picker on mount,
   * the project switch   so the list is already populated when the user opens
   * it. Reuses a copy inside the picker window and never throws: a failure is
   * recorded for the retry sweep exactly like a probe the picker asked for.
   */
  warm(projectId: string): void {
    // Register the project before its first probe lands, so an invalidation
    // that arrives mid-probe still knows to re-warm it.
    this.knownProjects.add(projectId)
    void this.refresh(projectId).catch(() => undefined)
  }

  /**
   * Mark every cached catalog stale and re-warm the projects on its own.
   *
   * Invalidation marks the answers wrong, not the catalog worthless: provider
   * availability, a completed sign-in, a hidden provider and a removed ACP
   * agent all invalidate from a surface the picker may not even be rendering.
   * The last catalogs therefore stay in the cache: an open picker keeps drawing
   * the models the user saw a moment ago, and a picker opened mid-re-warm is
   * never empty. The cleared freshness stamps are what force the re-probe that
   * replaces them, so what an invalidation does is hydrate optimistically, never
   * blank the list and wait.
   */
  invalidateAll(): void {
    for (const projectId of this.knownProjects) this.rewarmPending.add(projectId)
    this.invalidationEpoch++
    this.refreshedAt.clear()
    this.failedAt.clear()
    this.retryAttempts.clear()
    this.unionParts = null
    this.scheduleRewarm()
  }

  /**
   * Probe every invalidated project once, after the burst settles.
   *
   * The pause matters as much as the probe: several invalidation call sites
   * invalidate and then finish a main-side write of their own (a status check, a
   * sign-in probe), and re-probing beneath that write would cache the answer the
   * call site just made wrong.
   */
  private scheduleRewarm(): void {
    if (this.rewarmTimer !== null || this.rewarmPending.size === 0) return
    this.rewarmTimer = setTimeout(() => {
      this.rewarmTimer = null
      const targets = [...this.rewarmPending]
      this.rewarmPending.clear()
      for (const projectId of targets) void this.rewarm(projectId)
    }, REWARM_COALESCE_MS)
  }

  /** Probe one invalidated project, after any superseded probe has settled. */
  private async rewarm(projectId: string): Promise<void> {
    // A probe already in flight began before the invalidation, so it answers
    // with the state that was just rejected: wait for it rather than share it.
    const pending = this.inflight.get(projectId)
    if (pending) await pending.catch(() => undefined)
    await this.refresh(projectId, true).catch(() => undefined)
  }

  /** Overlay a saved custom provider onto every cached project immediately. */
  upsertCustomProvider(provider: BaseUrlProvider): void {
    this.customOverrides.set(this.customKey(provider.harnessId, provider.id), provider)
    this.invalidateAll()
  }

  /** Remove a deleted custom provider from every cached project immediately. */
  removeCustomProvider(harnessId: string, providerId: string): void {
    this.customOverrides.set(this.customKey(harnessId, providerId), null)
    this.invalidateAll()
  }

  private applyCustomOverrides(catalogs: ProviderCatalog[]): ProviderCatalog[] {
    const overriddenKeys = new Set(this.customOverrides.keys())
    const merged = catalogs.filter(
      (catalog) => !overriddenKeys.has(this.customKey(catalog.harnessId, catalog.id))
    )
    for (const provider of this.customOverrides.values()) {
      if (!provider?.enabled) continue
      merged.push({
        id: provider.id,
        name: provider.name,
        harnessId: provider.harnessId,
        models: provider.models.map((model) => ({
          id: model.id,
          providerId: provider.id,
          name: model.name,
          reasoning: model.reasoning,
          thinkingPresets: model.thinkingPresets,
          attachment: model.vision !== false,
          toolcall: true,
          contextWindow: model.contextWindow,
          fastSupported: false
        }))
      })
    }
    return merged
  }

  private customKey(harnessId: string, providerId: string): string {
    return `${harnessId}:${providerId}`
  }
}

export const providerCatalog = new ProviderCatalogStore()
