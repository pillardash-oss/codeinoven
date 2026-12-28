import { tick } from 'svelte'
import { markConversationPainted } from '$lib/conversation-painted'
import { scheduleDeferredWork } from '$lib/deferred-work'

import { invoke, waitForFeatures } from '$lib/ipc.svelte'
import { perfMarkNextPaint, perfSpan } from '$lib/perf-trace'
import { getProjectIcon, loadProjectIcons } from '$lib/project-icons'
import { reportError } from '$lib/stores/app-errors.svelte'
import { assistants } from '$lib/stores/assistants.svelte'
import { attentionState } from '$lib/stores/attention.svelte'
import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
import { gitState } from '$lib/stores/git.svelte'
import { notificationPanelState } from '$lib/stores/notification-panel.svelte'
import { projectFilesWorkspace } from '$lib/stores/project-files.svelte'
import { providerCatalog } from '$lib/stores/provider-catalog.svelte'
import { providerStore } from '$lib/stores/providers.svelte'
import { rendererRecovery } from '$lib/stores/renderer-recovery.svelte'
import { scopeState } from '$lib/stores/scope.svelte'
import { threadMessages } from '$lib/stores/thread-messages.svelte'
import { threadSettings } from '$lib/stores/thread-settings.svelte'
import { findEmptyNewThread, threadVisitKey, workspaceState } from '$lib/stores/workspace.svelte'
import {
  settingsForNewAssistantTask,
  settingsForNewThread,
  threadWithInheritedSettings,
  withProjectOven
} from '$lib/thread-settings-inheritance'
import { GLOBAL_BROWSER_PROJECT_ID } from '$shared/ipc-contract'
import type { Project, Thread } from '$shared/types'
import {
  ASSISTANT_SETUP_TITLE,
  ASSISTANT_SPACE_ID,
  DEFAULT_THREAD_TITLE,
  INBOX_PROJECT_ID,
  isBrowserAssistantThread,
  isOrchestrationChildThread
} from '$shared/types'

import { SvelteMap, SvelteSet } from 'svelte/reactivity'
import { assistantPrimaryModel } from '$shared/assistant-agents'
import { WorkspaceProjectDialogs } from '../WorkspaceProjectDialogs.svelte'
import type { Workspace } from './Workspace-board.svelte'
import { BoardUnit } from '$lib/components/board-unit'
/** Resolve on the next macrotask, after this one's work has had its frame. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** One concern of the Workspace board. */
export class WorkspaceCreateThreadInProject extends BoardUnit<Workspace> {
  constructor(root: Workspace) {
    super(root)
  }

  /** Builds the project dialogs once the sibling that deletes is there. */
  bindProjectDialogs(): void {
    this.projectDialogs = new WorkspaceProjectDialogs({
      getProjects: () => this.projects,
      setProjects: (next) => (this.projects = next),
      getProjectIcons: () => this.projectIcons,
      deleteProject: this.root.openThreadFromSwitcher.deleteProject
    })
  }
  projects = $state<Project[]>([])

  allThreads = $state<Thread[]>([])

  historyOffset = $state(0)

  /** Project icon data URLs keyed by project id. */
  projectIcons = new SvelteMap<string, string>()

  /** Set by `bind()`: the dialogs, which need a sibling that does not exist yet. */
  projectDialogs!: WorkspaceProjectDialogs

  // ─── Data loading ────────────────────────────────────────────────────────

  /** Keep keyed sidebar rows safe even when hydration and live updates overlap. */
  uniqueThreadList(threads: Thread[]): Thread[] {
    const seen = new SvelteSet<string>()
    return threads.filter((thread) => {
      if (seen.has(thread.id)) return false
      seen.add(thread.id)
      return true
    })
  }

  /** Insert or refresh a thread in the sidebar list. The bounded hydration
   *  query only loads recent threads, so a thread opened from the scope board
   *  or history   or one the harness just started working on   must be added
   *  on first sighting instead of silently dropped. */
  upsertThreadInList(thread: Thread): void {
    // Orchestration children (Assignment workers and auditors) are internals:
    // their activity rolls up onto the Sr. Engineer's row, so they never get a
    // sidebar row of their own. This guard lives here, not only at the call
    // sites, because the sidebar list is exactly the user-facing surface a
    // child must never enter   an unguarded ingestion (for example restoring
    // the last-open thread when the user had a worker open) previously inserted
    // one, and every later `thread:updated` for it was then skipped by the same
    // predicate, freezing that row on the stale snapshot it was restored with.
    if (isOrchestrationChildThread(thread)) return
    // A browser tab's assistant conversation lives in the hidden global browser
    // container. Its surface is the browser's own rail, so a `thread:updated`
    // broadcast for one must never plant a phantom row in the Threads timeline
    // (the browser store already owns that conversation).
    if (isBrowserAssistantThread(thread)) return
    const index = this.allThreads.findIndex((candidate) => candidate.id === thread.id)
    if (index < 0) {
      this.allThreads.unshift(thread)
      return
    }
    const existing = this.allThreads[index]
    const hasDuplicate = this.allThreads.some(
      (candidate, candidateIndex) => candidateIndex !== index && candidate.id === thread.id
    )
    if (!hasDuplicate && this.root.mergeThreadsInList.sidebarRowUnchanged(existing, thread)) return
    // Replace the row in place. Rebuilding the whole array for one row (a
    // `flatMap` over every thread on every `thread:updated`) gave the list a new
    // identity each time, so every derivation that reads it re-filtered and
    // re-sorted every project, and every mounted row was reconciled, for a
    // change that belongs to one row. An index write keeps the array and marks
    // exactly that element; the duplicate sweep stays, in place, for an
    // ingestion that ran twice.
    this.allThreads[index] = thread
    for (let candidate = this.allThreads.length - 1; candidate >= 0; candidate -= 1) {
      if (candidate !== index && this.allThreads[candidate]?.id === thread.id) {
        this.allThreads.splice(candidate, 1)
      }
    }
  }

  /**
   * Tell main the first screen is actually on the glass, releasing the splash.
   *
   * This is not a delay: it is the restore's own completion. When a thread is
   * being restored this waits for its transcript read and the frame that paints
   * it, so the window is revealed with the conversation already there rather
   * than with an empty shell whose messages arrive afterwards. With nothing to
   * restore it reports the empty state as soon as it is decided.
   */
  private async signalConversationReady(thread: Thread | null): Promise<void> {
    let readyMessages = 0
    if (thread) {
      await threadMessages.waitForLoad(thread.projectId, thread.id)
      // Hold the reveal until the transcript has rows, bounded so a genuinely
      // empty thread (a new one, whose first screen is its composer) never waits.
      const contentDeadline = Date.now() + 800
      while (
        threadMessages.messages(thread.projectId, thread.id).length === 0 &&
        Date.now() < contentDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 16))
      }
      // A large first load lands in tail-first batches; revealing the window
      // against the first batch would put the newest rows on screen and then
      // push them down as older ones arrive. Wait for the window to be whole,
      // bounded so a stuck reveal can never hold the splash.
      const deadline = Date.now() + 1_200
      while (threadMessages.revealing(thread.projectId, thread.id) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 16))
      }
      await tick()
      // Two frames, not one: the first commits the transcript's DOM, the second
      // means the compositor has drawn it. The old form raced a 120 ms timer
      // against a single rAF, so it could resolve before a frame was painted and
      // reveal the window on an empty column. The timer stays only as a failsafe
      // for a renderer that cannot produce a frame at all.
      await new Promise<void>((resolve) => {
        const failsafe = setTimeout(resolve, 1_000)
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            clearTimeout(failsafe)
            resolve()
          })
        })
      })
      readyMessages = threadMessages.messages(thread.projectId, thread.id).length
    }
    await invoke('app:conversationReady', readyMessages).catch(() => undefined)
    // The first screen is up. Everything that only enriches the app (the panel
    // chunks and their data) was queued behind this moment, so it starts here
    // instead of competing with the restore's own reads and renders.
    markConversationPainted()
  }

  async loadData(): Promise<void> {
    try {
      // Assistant View is a secondary surface and never hydrates in this pass:
      // its assistants and missed runs are deferred to post-paint (see the finally
      // block), so nothing about the assistant competes with the first usable
      // frame. The hidden assistant container itself is created by the main
      // process before navigation, so its project record is already in
      // `project:list`.
      const saved = rendererRecovery.selectedThread
      workspaceState.restoringLastThread = saved !== null
      // The conversation only needs the projects and the thread it restores
      // onto; its messages are already preloading (see main.ts). Read those two
      // and open the thread BEFORE the sidebar list is requested. The list is
      // the bigger read of the boot pass, and serializing the restore behind it
      // is what left a launch sitting on the Welcome screen for seconds before
      // the conversation it was supposed to restore appeared.
      const [projectList, savedThread] = await Promise.all([
        invoke('project:list'),
        saved
          ? invoke('thread:get', saved.projectId, saved.threadId).catch(() => null)
          : Promise.resolve(null)
      ])
      this.projects = projectList
      this.projectIcons.clear()
      // Publish the workspace with deterministic fallback icons immediately.
      // Custom icon IPC is cosmetic and must never delay the first usable frame.
      scopeState.setScopesFromProjects(projectList, this.projectIcons)
      const restoredThread =
        savedThread && !savedThread.archived && savedThread.projectId === saved?.projectId
          ? savedThread
          : null
      if (restoredThread) {
        this.upsertThreadInList(restoredThread)
        workspaceState.openThread(
          restoredThread,
          projectList.find((candidate) => candidate.id === restoredThread.projectId) ?? null,
          undefined,
          { deferContextPanel: true }
        )
        // Read-settling for programmatic selections is centralized in the
        // selected-thread effect above; startup restore needs no extra call.
        void scopeState.ensureBoardLoaded(restoredThread.projectId)
        void this.signalConversationReady(restoredThread)
      } else if (!saved) {
        // No thread to restore: the empty state is the first screen, so stop
        // holding the neutral restore surface now instead of after the sidebar.
        workspaceState.restoringLastThread = false
        void this.signalConversationReady(null)
      }

      // Sidebar hydration follows the conversation the restore just started.
      const threadList = await invoke('thread:listRecentPerProject')
      const uniqueThreads = this.uniqueThreadList(threadList)
      this.allThreads = uniqueThreads.filter((t) => !isOrchestrationChildThread(t))
      // A restored thread beyond the bounded recent slice keeps its row.
      if (restoredThread) this.upsertThreadInList(restoredThread)
      this.historyOffset = uniqueThreads.length
      this.root.mergeThreadsInList.hasMoreHistory = false
      // Restore what the last session left in the durable inbox, alongside the
      // thread-state hydration below. Deliberately not awaited: hydration
      // already refills the statuses it can see on its own, and the restored
      // entries merge in whenever the read lands (both paths dedupe on id).
      void notificationPanelState.restoreFromStore()
      void notificationPanelState.hydrateFromThreads(uniqueThreads, projectList)
      scopeState.setThreads(uniqueThreads)
      void this.rescueDraftThreads()
      this.root.switcherPanelTabs.sidebar.initExpandedFolders(projectList.filter((p) => !p.hidden))
      void loadProjectIcons(projectList).then((icons) => {
        for (const [projectId, iconUrl] of icons) this.projectIcons.set(projectId, iconUrl)
        scopeState.setScopesFromProjects(projectList, this.projectIcons)
      })
      // The saved thread's own read failed or fell outside the slice: resolve it
      // from the list before giving up on the selection.
      if (!workspaceState.selectedThread && saved) {
        const fromList = uniqueThreads.find(
          (candidate) =>
            candidate.id === saved.threadId &&
            candidate.projectId === saved.projectId &&
            !candidate.archived
        )
        if (fromList) {
          this.upsertThreadInList(fromList)
          workspaceState.openThread(
            fromList,
            projectList.find((candidate) => candidate.id === fromList.projectId) ?? null,
            undefined,
            { deferContextPanel: true }
          )
          void scopeState.ensureBoardLoaded(fromList.projectId)
          void this.signalConversationReady(fromList)
        } else {
          rendererRecovery.clearSelectedThread()
          void this.signalConversationReady(null)
        }
      }
      workspaceState.restoringLastThread = false

      // Restore the last active project even without a thread
      if (rendererRecovery.selectedProjectId && !workspaceState.activeProject) {
        const project = projectList.find((p) => p.id === rendererRecovery.selectedProjectId) ?? null
        if (project) {
          workspaceState.activeProject = project
          workspaceState.activeProjectIconUrl = this.projectIcons.get(project.id) ?? null
        }
      }
      // App-start Git discovery launches several local subprocesses, and its
      // stale-gated fetch opens a network round trip. Keep both out of the first
      // usable frame: the delay lands them once the restored conversation has
      // painted, and thread selection or opening the Git panel still triggers
      // them immediately when the user gets there first. Triggering the fetch
      // here is what keeps it off the panel's open path, where a user asking the
      // panel for something is the last moment a round trip should start.
      window.setTimeout(() => {
        gitState.notifyAppStarted(workspaceState.activeProject)
      }, 2000)

      // The workspace is the single owner of initial hydration. Keep provider
      // catalog work after the first data pass and after a frame so startup
      // thread rendering is not competing with model discovery.
      void waitForFeatures()
        .then(() => {
          window.requestAnimationFrame(() => {
            const targets = scopeState.activeProjectId
              ? [scopeState.activeProjectId, INBOX_PROJECT_ID]
              : [INBOX_PROJECT_ID]
            void providerCatalog.init(targets, { refresh: false })
            void providerStore.init()
          })
        })
        // A feature graph that never started is reported by `waitForFeatures`, so
        // the workspace never turns that into an unhandled rejection.
        .catch(() => undefined)

      // Never auto-create a chat, thread, or project on startup   the user
      // (or the onboarding tour) initiates that. When no thread was restored
      // from the recovery snapshot, reopen the last thread the user actually
      // visited (recentThreadVisits is persisted visit order); fall back to
      // the most recently active thread of the mode. allThreads order is not
      // visit recency (listRecent hoists the selected project first), so it
      // must never be used to guess the last-open thread.
      if (this.root.props.active && !workspaceState.selectedThread) {
        const wantChat = this.root.props.mode === 'chats'
        const candidates = this.allThreads.filter(
          (t) => !t.archived && (t.projectId === INBOX_PROJECT_ID) === wantChat
        )
        const byVisit = new SvelteMap(candidates.map((t) => [threadVisitKey(t), t]))
        const last =
          workspaceState.recentThreadVisits
            .map((key) => byVisit.get(key))
            .find((t) => t !== undefined) ??
          candidates.sort((a, b) => b.lastActivity - a.lastActivity)[0]
        if (last) {
          workspaceState.openThread(
            last,
            projectList.find((candidate) => candidate.id === last.projectId) ?? null
          )
          void scopeState.ensureBoardLoaded(last.projectId)
        }
      }
    } catch {
      this.projects = []
      this.allThreads = []
    } finally {
      workspaceState.restoringLastThread = false
      this.root.switcherPanelTabs.loading = false
      void invoke('app:rendererReady').catch(() => undefined)
      // Assistant View hydrates only after the main project view has landed.
      // Deferred work runs once the shell has painted and the renderer is idle,
      // so assistant/missed-run reads can never occupy the startup frame or race
      // the project and thread hydration for the main process. Idempotent: a
      // second call is a no-op, and re-scheduling replaces the pending task.
      scheduleDeferredWork('assistant:hydrate', () => {
        assistants.initialize()
        attentionState.initialize()
      })
    }
  }

  /**
   * Lightweight re-sync of the project/thread lists when the shell becomes
   * visible again after a trip to Settings or Scope. The full loadData() pass
   * is intentionally not re-run: it would reset folder expansion and re-restore
   * the thread, and the open thread never unmounts so it needs no re-fetch.
   *
   * The thread re-sync **merges** into the list rather than replacing it.
   * `thread:listRecentPerProject` is the bounded first-paint slice   ten rows per
   * project   while the Threads view hydrates up to two hundred rows from the
   * global list. Replacing the list with the slice unmounted every hydrated row,
   * and the Threads view's own hydration then rebuilt them right after the
   * switch: the list visibly shrank to the slice and grew back over about a
   * second, in two blocking passes. Merging refreshes the rows the slice knows
   * about (a rename, a status change, a thread created while the workspace was
   * hidden) and leaves the hydrated ones in place, so the re-sync never has to
   * undo itself. The pager bookkeeping is deliberately left alone for the same
   * reason: the rows it accounts for are still in the list.
   */
  async refreshListData(): Promise<void> {
    try {
      const [projectList, threadList] = await Promise.all([
        invoke('project:list'),
        invoke('thread:listRecentPerProject')
      ])
      this.projects = projectList
      const uniqueThreads = this.uniqueThreadList(threadList)
      this.root.mergeThreadsInList.mergeThreadsInList(uniqueThreads)
      void notificationPanelState.hydrateFromThreads(uniqueThreads, projectList)
      this.projectIcons.clear()
      for (const [projectId, iconUrl] of await loadProjectIcons(projectList)) {
        this.projectIcons.set(projectId, iconUrl)
      }
      scopeState.setScopesFromProjects(projectList, this.projectIcons)
      // Hand the scope store the list this workspace holds now, not the bounded
      // slice: its own merge protects board-hydrated projects, but the Threads
      // view's hydrated rows live here, and seeding the scope store with the
      // slice alone would drop them from the docked sidebar and the board.
      // Archived rows and the reserved browser container stay out, exactly as
      // `scopeState.updateThread` filters them on every other ingestion path.
      scopeState.setThreads(
        this.uniqueThreadList(this.allThreads).filter(
          (thread) => !thread.archived && thread.projectId !== GLOBAL_BROWSER_PROJECT_ID
        )
      )
      void this.rescueDraftThreads()
    } catch {
      // Non-fatal   keep the current lists on failure.
    }
  }

  /**
   * Settle every stored draft against the row the database holds for its thread.
   *
   * A renderer snapshot can outlive the draft it describes: the message was sent,
   * its turn started, and the tab was refreshed before anything told this window.
   * The row is the truth on whether a draft still exists, so this asks it for each
   * stored draft and drops the ones it no longer carries, label cookie included,
   * which is what stops a cleared draft from being restored as a ghost.
   *
   * Nothing is dropped on a failed read, and a draft whose commit this window
   * still owes is left alone: it is about to be in the row.
   */
  private async settleDraftsWithSlot(): Promise<void> {
    const refs = rendererRecovery.listDraftThreadRefs()
    if (refs.length === 0) return
    let next = 0
    const settleOne = async (): Promise<void> => {
      while (next < refs.length) {
        const ref = refs[next]
        next += 1
        if (!ref) continue
        let thread: Thread | null
        try {
          thread = await invoke('thread:get', ref.projectId, ref.threadId)
        } catch {
          continue
        }
        if (!thread) continue
        rendererRecovery.reconcileDraftWithSlot(
          ref.projectId,
          ref.threadId,
          thread.draftJson ?? null
        )
      }
    }
    await Promise.all(
      Array.from(
        { length: Math.min(this.root.switcherPanelTabs.DRAFT_RESCUE_CONCURRENCY, refs.length) },
        settleOne
      )
    )
  }

  async rescueDraftThreads(): Promise<void> {
    if (this.root.switcherPanelTabs.rescuingDraftThreads) return
    this.root.switcherPanelTabs.rescuingDraftThreads = true
    try {
      await this.settleDraftsWithSlot()
      const known = new SvelteSet([
        ...this.allThreads.map((thread) => thread.id),
        ...scopeState.allScopeThreads.map((thread) => thread.id)
      ])
      const candidates = rendererRecovery
        .listDraftThreadRefs()
        .filter(
          (ref) =>
            !known.has(ref.threadId) &&
            !this.root.switcherPanelTabs.unreachableDraftRefs.has(
              this.root.switcherPanelTabs.draftRefKey(ref.projectId, ref.threadId)
            )
        )
      const gone: Array<{ projectId: string; threadId: string }> = []
      let next = 0
      const resolveOne = async (): Promise<void> => {
        while (next < candidates.length) {
          const ref = candidates[next]
          next += 1
          if (!ref) continue
          let thread: Thread | null
          try {
            thread = await invoke('thread:get', ref.projectId, ref.threadId)
          } catch {
            // A read that failed says nothing about the thread, so neither the
            // draft nor a verdict may be drawn from it: leave both for the next
            // pass rather than forgetting content on a transient error.
            continue
          }
          if (!thread) {
            gone.push(ref)
            continue
          }
          if (thread.archived || isOrchestrationChildThread(thread)) {
            this.root.switcherPanelTabs.unreachableDraftRefs.add(
              this.root.switcherPanelTabs.draftRefKey(ref.projectId, ref.threadId)
            )
            continue
          }
          this.upsertThreadInList(thread)
          scopeState.updateThread(thread)
        }
      }
      const workers = Math.min(
        this.root.switcherPanelTabs.DRAFT_RESCUE_CONCURRENCY,
        candidates.length
      )
      await Promise.all(Array.from({ length: workers }, resolveOne))
      rendererRecovery.forgetDraftRefs(gone)
      // Threads flagged drafting in the DB (this or another instance's draft
      // commits) must surface too, even when they fell outside the bounded
      // first-paint slice: a thread being dictated in another window can never
      // be dropped from the listing. Their drafts seed the local recovery
      // Store whenever this window does not hold a newer local draft.
      const draftingThreads = await invoke('thread:listDrafting').catch(() => [] as Thread[])
      for (const thread of draftingThreads) {
        rendererRecovery.importDbDraft(thread.projectId, thread.id, thread.draftJson ?? null)
        if (
          thread.archived ||
          isOrchestrationChildThread(thread) ||
          this.allThreads.some((candidate) => candidate.id === thread.id) ||
          scopeState.allScopeThreads.some((candidate) => candidate.id === thread.id)
        ) {
          continue
        }
        this.upsertThreadInList(thread)
        scopeState.updateThread(thread)
      }
    } finally {
      this.root.switcherPanelTabs.rescuingDraftThreads = false
    }
  }

  /** Explicit timeline expansion. The initial shell intentionally carries
   * only a bounded recent slice; older tasks remain paged and deduped. */
  async loadHistoryPage(): Promise<void> {
    if (this.root.switcherPanelTabs.historyLoading || !this.root.mergeThreadsInList.hasMoreHistory)
      return
    this.root.switcherPanelTabs.historyLoading = true
    try {
      const page = await invoke('thread:listHistoryPage', {
        limit: this.root.switcherPanelTabs.HISTORY_PAGE_LIMIT,
        offset: this.historyOffset
      })
      this.historyOffset += page.length
      this.root.mergeThreadsInList.hasMoreHistory =
        page.length === this.root.switcherPanelTabs.HISTORY_PAGE_LIMIT
      const uniqueCurrentThreads = this.uniqueThreadList(this.allThreads)
      const known = new SvelteSet(uniqueCurrentThreads.map((thread) => thread.id))
      const additions = this.uniqueThreadList(page).filter(
        (thread) => !known.has(thread.id) && !isOrchestrationChildThread(thread)
      )
      scopeState.mergeThreads(page)
      if (additions.length > 0 || uniqueCurrentThreads.length !== this.allThreads.length) {
        this.allThreads = [...uniqueCurrentThreads, ...additions]
      }
    } finally {
      this.root.switcherPanelTabs.historyLoading = false
    }
  }

  /**
   * Fetch a project's older threads from the DB when its sidebar list is
   * expanded past the per-project hydration slice. Results accumulate in
   * `allThreads`, so subsequent renders are served from the in-memory cache.
   */
  async loadProjectThreadsPage(projectId: string): Promise<void> {
    if (this.root.switcherPanelTabs.projectPageLoading === projectId) return
    this.root.switcherPanelTabs.projectPageLoading = projectId
    try {
      const offset = this.root.switcherPanelTabs.projectPageOffsets.get(projectId) ?? 0
      const page = await invoke('thread:listProjectPage', {
        projectId,
        limit: this.root.switcherPanelTabs.PROJECT_PAGE_LIMIT,
        offset
      })
      this.root.switcherPanelTabs.projectPageOffsets.set(projectId, offset + page.length)
      if (page.length < this.root.switcherPanelTabs.PROJECT_PAGE_LIMIT)
        this.root.switcherPanelTabs.projectExhausted.add(projectId)
      const additions = page
        .filter((t) => !isOrchestrationChildThread(t))
        .filter((t) => !this.allThreads.some((existing) => existing.id === t.id))
      if (additions.length > 0) {
        this.allThreads = [...this.allThreads, ...additions]
        for (const thread of additions) {
          if (!thread.archived) scopeState.updateThread(thread)
        }
      }
      // Reveal the freshly fetched rows immediately   the user asked for older
      // threads, so they must not need a second "Show more" click to see them.
      if (additions.length > 0 || page.length > 0) {
        const folderThreads = this.allThreads.filter(
          (t) => t.projectId === projectId && !t.archived && !t.pinned
        )
        this.root.switcherPanelTabs.sidebar.extendVisibleCount(
          projectId,
          additions.length,
          folderThreads.length
        )
      }
    } finally {
      this.root.switcherPanelTabs.projectPageLoading = null
    }
  }

  /** Create a project task by cloning the active thread; fresh installs use the saved defaults. */
  async createThreadInProject(
    project: Project,
    requestedBucketId?: string,
    /** Assistant-space grouping: the assistant the new task belongs to, and whether
     *  this is an assistant's seed "Getting started" thread. */
    assistant: { assistantId?: string; gettingStarted?: boolean } = {}
  ): Promise<Thread> {
    const assistantId = assistant.assistantId
    const gettingStarted = assistant.gettingStarted === true
    // A task created inside an assistant starts on demand: it runs only when the
    // user switches its own schedule on, so a thread they open to work with the
    // assistant never becomes a quiet recurring job of the assistant. The
    // assistant's seed Getting started thread is the exception: it carries the
    // assistant's own clock.
    const needsOnDemand = assistantId !== undefined && !gettingStarted
    // Scope inheritance mirrors settings inheritance: the new thread object
    // carries the current thread's scope bucket, nothing more. It must never
    // activate the scope sidebar or switch the view  that side effect is
    // reserved for callers that explicitly ask for a scope bucket (scope
    // board's new-thread action, file-tree drop, ...).
    const activeThread = workspaceState.selectedThread
    const inheritedBucketId =
      activeThread && activeThread.projectId === project.id ? activeThread.scopeBucketId : undefined
    const scopeBucketId = requestedBucketId ?? inheritedBucketId
    // The assistant space is its own model-memory family: a new task inherits
    // the assistant task in focus, and nothing else, so a chat or project
    // thread that happens to be selected never leaks into the assistant space.
    // A task of another assistant is not a source either: it carries that
    // assistant's Oven and workspace, which do not belong to this one.
    const assistantFocus =
      project.id === ASSISTANT_SPACE_ID &&
      activeThread?.projectId === ASSISTANT_SPACE_ID &&
      (assistantId === undefined || activeThread.assistantId === assistantId)
        ? activeThread
        : null
    const assistantRecord =
      assistantId === undefined
        ? null
        : (assistants.assistants.find((candidate) => candidate.id === assistantId) ?? null)
    const assistantPrimary =
      project.id === ASSISTANT_SPACE_ID && assistantRecord
        ? assistantPrimaryModel(assistantRecord.agents)
        : undefined
    const inheritedSettings =
      project.id === ASSISTANT_SPACE_ID
        ? settingsForNewAssistantTask(
            assistantFocus,
            threadSettings.lastUsed,
            assistantRecord?.execution,
            assistantPrimary
          )
        : withProjectOven(
            settingsForNewThread(activeThread, threadSettings.lastUsed),
            project,
            activeThread?.projectId === project.id
          )
    const existing = findEmptyNewThread(this.allThreads, project.id, scopeBucketId)
    if (existing) {
      // An assistant-scoped create always lands inside its assistant, even when it
      // reuses a blank thread: the reused row predates this call, so its
      // grouping and setup label are applied here rather than at creation time.
      // A task the user creates starts off the assistant's clock (see needsOnDemand
      // above), so a reused blank row is put back on demand here too.
      const regroup = assistantId !== undefined && existing.assistantId !== assistantId
      const needsSetupPatch = gettingStarted && existing.assistantGettingStarted !== true
      // A task created inside an assistant always adopts the assistant's own
      // settings on reuse, including its primary model, so a blank row left from
      // earlier can never open on a model different from the one it will run.
      const needsSettingsUpdate =
        assistantId !== undefined || Boolean(activeThread?.settings) || Boolean(project.ovenId)
      const optimistic: Thread = {
        ...existing,
        ...(needsSettingsUpdate ? { settings: inheritedSettings } : {}),
        // An assistant's knowledge ("Getting started") thread is pinned for life, and
        // a reused blank row must join the Pinned section too.
        ...(gettingStarted ? { pinned: true } : {}),
        ...(regroup ? { assistantId } : {}),
        ...(needsOnDemand ? { scheduled: false } : {}),
        ...(gettingStarted
          ? {
              title: ASSISTANT_SETUP_TITLE,
              titleSource: 'manual' as const,
              assistantGettingStarted: true
            }
          : {})
      }
      if (regroup || needsSetupPatch || needsOnDemand || needsSettingsUpdate) {
        this.upsertThreadInList(optimistic)
        if (workspaceState.selectedThread?.id === existing.id) {
          workspaceState.updateThread(optimistic)
        }
        const persist = async (): Promise<void> => {
          if (regroup && assistantId) {
            this.upsertThreadInList(await assistants.assignTask(existing.id, assistantId))
          }
          if (needsOnDemand) {
            this.upsertThreadInList(await assistants.setTaskScheduled(existing.id, false))
          }
          if (needsSetupPatch) {
            this.upsertThreadInList(
              await invoke('thread:update', existing.projectId, existing.id, {
                title: ASSISTANT_SETUP_TITLE,
                titleSource: 'manual',
                assistantGettingStarted: true
              })
            )
            // `thread:update` cannot carry the pin, and the knowledge thread is
            // pinned for life, so a reused blank row is pinned in its own write.
            this.upsertThreadInList(
              await invoke('thread:setPinned', existing.projectId, existing.id, true)
            )
          }
          if (needsSettingsUpdate) {
            this.upsertThreadInList(
              await invoke(
                'thread:updateSettings',
                existing.projectId,
                existing.id,
                inheritedSettings
              )
            )
          }
          const current = this.allThreads.find((candidate) => candidate.id === existing.id)
          if (current && workspaceState.selectedThread?.id === existing.id) {
            workspaceState.updateThread(current)
          }
        }
        void persist().catch(() => undefined)
      }
      if (workspaceState.selectedThread?.id === existing.id) {
        workspaceState.requestFocusComposer()
      } else {
        // Open instantly   settings/lifecycle sync is best-effort off the critical path
        // A project bound to an Oven always refreshes the reused blank thread, so
        // it starts on the project's Oven even when nothing was open to inherit.
        const thread = optimistic
        this.upsertThreadInList(thread)
        threadMessages.seedEmpty(thread.projectId, thread.id)
        // Empty-state creation (no existing thread open): the reused blank
        // thread still counts as the fresh thread this moment created.
        if (!activeThread) workspaceState.markThreadFreshFromEmptyState(thread.id)
        workspaceState.openThread(thread, project)
        if (scopeBucketId) {
          scopeState.updateThread(thread)
        }
        if (requestedBucketId) {
          scopeState.showSidebarForThread(thread, requestedBucketId)
        }
      }
      return optimistic
    }
    // Instant mount: create optimistic thread locally so the composer
    // paints on the same tick as the click   no IPC on the critical path.
    // Git branch and persistence hydrate async via the thread:update broadcast.
    //
    // Measured as two spans on purpose. The first ends when the composer has a
    // thread to draw; the second covers the background persistence the user is
    // not waiting for. Reporting them as one number would blame the click for
    // work that finishes after the screen has already updated.
    const createSpan = perfSpan('thread.create', {
      projectId: project.id,
      assistant: assistantId !== undefined,
      scopeBucket: requestedBucketId !== undefined
    })
    // Marks inside the create span, because the span alone cannot say which of
    // its stages the click was waiting on. Every one of them runs on the click.
    const optimisticId = this.root.markThreadReadAndApply.newOptimisticThreadId()
    createSpan.mark('id')
    const optimisticThread = {
      id: optimisticId,
      projectId: project.id,
      providerId: 'pi' as const,
      title: gettingStarted ? ASSISTANT_SETUP_TITLE : DEFAULT_THREAD_TITLE,
      titleSource: gettingStarted ? ('manual' as const) : ('default' as const),
      status: 'created' as const,
      // The knowledge thread is pinned from the instant it exists, so it never
      // appears outside the Pinned section and is never an eviction candidate.
      pinned: gettingStarted,
      archived: false,
      read: true,
      settings: inheritedSettings,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastActivity: Date.now(),
      workingDirectory: project.path,
      ...(assistantId ? { assistantId } : {}),
      ...(needsOnDemand ? { scheduled: false } : {}),
      ...(gettingStarted ? { assistantGettingStarted: true } : {}),
      ...(scopeBucketId ? { scopeBucketId } : {})
    }
    // Apply inherited settings immediately so the composer has correct model
    const thread = optimisticThread as unknown as typeof optimisticThread & {
      settings: typeof inheritedSettings
    }
    createSpan.mark('thread')
    // The list is not the click. A new thread reaches the sidebar as a row in a
    // list of hundreds, and writing it here rebuilds that list's derivations in
    // the same task that mounts the conversation, so the blank pane the user
    // asked for waits behind the sidebar row nobody is looking at yet. The row
    // lands in the task after the pane has had its frame; the conversation is
    // already open and does not read this list to draw itself.
    threadMessages.seedEmpty(thread.projectId, thread.id)
    createSpan.mark('seed')
    // Sidebar folder expansion is not on the first frame: the composer and the
    // cleared conversation are what the click has to deliver, and a folder that
    // is already open does not change by being told so one frame earlier.
    scheduleDeferredWork('createThread:expandFolder', () => {
      this.root.switcherPanelTabs.sidebar.expandedFolders.add(project.id)
    })
    if (scopeBucketId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (scopeBucketId) scopeState.updateThread(thread as any)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (requestedBucketId) scopeState.showSidebarForThread(thread as any, requestedBucketId)
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    workspaceState.openThread(thread as any, project)
    createSpan.mark('open')
    // Empty-state creation (no existing thread was open): this new thread gets
    // the centered composer head start even if the project holds other threads.
    // Threads created from an existing thread never get the marker.
    if (!activeThread) workspaceState.markThreadFreshFromEmptyState(thread.id)
    // The click is done when the pane exists, which is now. The span ends here so
    // it measures the interaction; the paint mark starts here so it measures when
    // the user could see it. Both used to include the sidebar write below, which
    // is why neither could say which of them was slow.
    createSpan.end('ok')
    perfMarkNextPaint('thread.create.paint', { projectId: project.id })
    // Yield once so the pane built above gets its own frame, then put the row in
    // the sidebar list. One task, not one interaction: the row appears before a
    // reader can move their eyes to it, and the click no longer pays for it.
    await nextTask()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.upsertThreadInList(thread as any)
    createSpan.mark('row')
    // Persist in background with the same stable id   no ID swap, branch
    // detection runs after the first thread:update broadcast, never blocking typing.
    const persistSpan = perfSpan('thread.create.persist', { projectId: project.id })
    void invoke('thread:create', {
      id: optimisticId,
      projectId: project.id,
      providerId: 'pi',
      title: gettingStarted ? ASSISTANT_SETUP_TITLE : DEFAULT_THREAD_TITLE,
      workingDirectory: project.path,
      settings: inheritedSettings,
      ...(scopeBucketId ? { scopeBucketId } : {}),
      ...(assistantId ? { assistantId } : {}),
      ...(needsOnDemand ? { scheduled: false } : {}),
      ...(gettingStarted ? { titleSource: 'manual' as const, assistantGettingStarted: true } : {})
    })
      .then((created) => {
        persistSpan.end('ok')
        // Server confirms with same id; upsert the authoritative row (now with branch when ready)
        const confirmed = activeThread?.settings
          ? threadWithInheritedSettings(created, inheritedSettings)
          : created
        this.upsertThreadInList(confirmed)
        // The conversation is already open and its selector says so, so this is
        // the same thread with a better row, not a second open: `openThread`
        // again would re-record the visit, re-stamp every row's age, walk the
        // notice list and persist the selection a second time, each of them an
        // IPC or a storage write the user is waiting behind for no new state.
        workspaceState.adoptConfirmedThread(confirmed)
        // The inherited settings are already on the row: `thread:create` was
        // handed them above and persisted them. A second `thread:updateSettings`
        // cost an IPC round trip, two synchronous SQLite statements on the
        // Electron main thread and a whole second `thread:update` fan-out for a
        // row that would not change.
      })
      .catch((error) => {
        persistSpan.fail(error)
        // Creation failed   remove the optimistic thread so the UI does not strand on a phantom
        const idx = this.allThreads.findIndex((t) => t.id === optimisticId)
        if (idx !== -1) this.allThreads.splice(idx, 1)
        if (workspaceState.selectedThread?.id === optimisticId) {
          workspaceState.clearThread()
        }
        reportError(error, 'The new thread could not be created.')
      })
    return thread as unknown as Thread
  }

  async openProjectFileFromCommand(
    projectId: string,
    path: string,
    kind: 'file' | 'directory' | 'reveal'
  ): Promise<void> {
    const project = this.projects.find((candidate) => candidate.id === projectId)
    if (!project || project.source !== 'local' || !project.path) return

    // Preserve the current content view (remember the project sidebar state)
    // instead of forcing the Projects view. Chats cannot host a project file.
    if (this.root.props.mode === 'chats') {
      this.root.props.navigate('projects')
    } else if (!this.root.props.active) {
      this.root.props.navigate(this.root.props.mode)
    }

    let projectThread: Thread | null =
      this.root.openThreadFromSwitcher.selectedThread?.projectId === projectId
        ? this.root.openThreadFromSwitcher.selectedThread
        : this.allThreads
            .filter((thread) => thread.projectId === projectId && !thread.archived)
            .sort((a, b) => b.lastActivity - a.lastActivity)[0]

    if (projectThread) {
      await this.root.openThreadFromSwitcher.openThread(projectThread)
    } else {
      // No thread yet   create one so the file opens inside a real thread context.
      await this.createThreadInProject(project)
      projectThread =
        workspaceState.selectedThread?.projectId === projectId
          ? workspaceState.selectedThread
          : null
      if (!projectThread) {
        workspaceState.clearThread()
        workspaceState.activeProject = project
        workspaceState.activeProjectIconUrl = getProjectIcon(
          project,
          this.projectIcons.get(project.id)
        )
        rendererRecovery.setSelectedProject(project.id)
        contextSidebarState.activateThread(project.id, '')
      }
    }

    await projectFilesWorkspace.loadDirectory(project.id, '')
    contextSidebarState.openFiles(project.id, projectThread?.id ?? '')
    if (kind === 'directory') {
      await projectFilesWorkspace.revealFile(project.id, path)
      projectFilesWorkspace.markDirectoryExpanded(project.id, path)
      await projectFilesWorkspace.loadDirectory(project.id, path, true)
    } else if (kind === 'reveal') {
      // A reveal only points the tree at the file: opening a viewer is the
      // command palette's own promise for a file result, not this caller's.
      await projectFilesWorkspace.revealFileInTree(project.id, path)
    } else {
      await projectFilesWorkspace.openFile(project.id, path)
      await projectFilesWorkspace.revealFile(project.id, path)
    }
  }
}
