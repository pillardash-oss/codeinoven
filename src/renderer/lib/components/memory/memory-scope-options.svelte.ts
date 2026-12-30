import { SvelteMap } from 'svelte/reactivity'
import { invoke } from '$lib/ipc.svelte'
import { assistants } from '$lib/stores/assistants.svelte'
import { scopeState, type ScopeProject } from '$lib/stores/scope.svelte'
import {
  ASSISTANT_SPACE_ID,
  isAssistantRunThread,
  isAssistantSetupThread,
  type Assistant,
  type ScopeBucket,
  type Thread
} from '$shared/types'

/** How long a project's thread list stays reusable across picker opens. */
const THREADS_TTL_MS = 30_000

/** How long the assistant task picker list stays reusable. */
const TASKS_TTL_MS = 30_000

/**
 * Picker data for the memory scope controls.
 *
 * Projects come from the app-wide scope store, which every surface already
 * loads, so opening a picker costs nothing. Threads are heavier and per
 * project, so each project's list is fetched once on demand and cached for a
 * short window instead of loading every thread in the app.
 */
class MemoryScopeOptionsState {
  threadsByProject: Map<string, Thread[]> = $state(new SvelteMap())
  loadingProjectIds: string[] = $state([])
  taskThreads: Thread[] = $state([])
  tasksLoading: boolean = $state(false)
  private fetchedAt = new Map<string, number>()
  private inflight = new Map<string, Promise<void>>()
  private tasksFetchedAt = 0
  private tasksInflight: Promise<void> | null = null

  get projects(): ScopeProject[] {
    return scopeState.projects
  }

  /** Assistants offered by the "One assistant" picker. The assistant store is
   *  app-wide, so it is read directly instead of being re-fetched per panel. */
  get assistants(): readonly Assistant[] {
    return assistants.assistants
  }

  /** Stored custom icon data URLs, so a picked assistant shows its own mark. */
  get assistantIconUrls(): ReadonlyMap<string, string> {
    return assistants.iconUrls
  }

  /**
   * The project's feature scopes, offered by the scope picker.
   *
   * Read from the shared scope board cache rather than fetched per panel: the
   * board is loaded once per project and every other scope surface reads the
   * same map, so opening a memory picker costs nothing new.
   */
  bucketsFor(projectId?: string): ScopeBucket[] {
    if (!projectId) return []
    const buckets = scopeState.boards.get(projectId)?.buckets ?? []
    return [...buckets].sort((a, b) => a.sortOrder - b.sortOrder)
  }

  /** Load a project's scope board for the picker. Safe to spam: the store caches it. */
  async ensureBuckets(projectId?: string): Promise<void> {
    if (!projectId || scopeState.hasBoard(projectId)) return
    await scopeState.cacheBoardForLookup(projectId)
  }

  /** Load the assistant list on the first panel that needs it. Safe to spam:
   *  the store ignores a second initialize and refreshes itself on mutations. */
  ensureAssistants(): void {
    assistants.initialize()
  }

  threadsFor(projectId?: string): Thread[] {
    if (!projectId) return []
    return this.threadsByProject.get(projectId) ?? []
  }

  isLoading(projectId?: string): boolean {
    return projectId ? this.loadingProjectIds.includes(projectId) : false
  }

  /** Load a project's threads if they are missing or stale. Safe to spam. */
  async ensureThreads(projectId?: string): Promise<void> {
    if (!projectId) return
    const fetchedAt = this.fetchedAt.get(projectId) ?? 0
    if (this.threadsByProject.has(projectId) && Date.now() - fetchedAt < THREADS_TTL_MS) return
    const pending = this.inflight.get(projectId)
    if (pending) return pending
    const request = this.loadThreads(projectId).finally(() => this.inflight.delete(projectId))
    this.inflight.set(projectId, request)
    return request
  }

  private async loadThreads(projectId: string): Promise<void> {
    this.loadingProjectIds = [...this.loadingProjectIds, projectId]
    try {
      const threads = await invoke('thread:list', projectId)
      this.threadsByProject.set(projectId, threads)
      this.fetchedAt.set(projectId, Date.now())
    } catch {
      // A failed picker read must never blank data that already rendered.
    } finally {
      this.loadingProjectIds = this.loadingProjectIds.filter((id) => id !== projectId)
    }
  }

  /** Load the assistant task picker list if it is missing or stale. */
  async ensureTasks(): Promise<void> {
    if (this.tasksFetchedAt > 0 && Date.now() - this.tasksFetchedAt < TASKS_TTL_MS) return
    if (this.tasksInflight) return this.tasksInflight
    const request = this.loadTasks().finally(() => {
      this.tasksInflight = null
    })
    this.tasksInflight = request
    return request
  }

  private async loadTasks(): Promise<void> {
    this.tasksLoading = true
    try {
      const threads = await invoke('thread:list', ASSISTANT_SPACE_ID)
      this.taskThreads = threads
        .filter(
          (thread) =>
            !thread.archived && !isAssistantRunThread(thread) && !isAssistantSetupThread(thread)
        )
        .sort((left, right) => right.lastActivity - left.lastActivity)
      this.tasksFetchedAt = Date.now()
    } catch {
      // A failed picker read must never blank data that already rendered.
    } finally {
      this.tasksLoading = false
    }
  }
}

export const memoryScopeOptions = new MemoryScopeOptionsState()
