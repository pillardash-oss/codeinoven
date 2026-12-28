import { bindOvenRootThread } from '$lib/oven-root-target'
/**
 * Shared workspace state — lets the app header reflect the active thread
 * (title, connection source, status, history, sources, terminal) without prop-drilling
 * through view components.
 */
import type { Project, Thread } from '$shared/types'
import { SvelteSet } from 'svelte/reactivity'
import { DEFAULT_SCOPE_BUCKET_ID, activeThreadRowId } from '$shared/types'
import { threadStatusPolicy } from '$shared/thread-status-policy'
import type { AgentSource } from '$lib/agent-sources'
import type { AgentRunningProcess } from '$shared/types'
import { contextSidebarState } from './context-sidebar.svelte'
import { rendererRecovery, type SelectedThreadReference } from './renderer-recovery.svelte'
import { contentThreadFamily, type ContentThreadFamily } from '$lib/content-view-threads'
import { notificationPanelState } from './notification-panel.svelte'
import { gitState } from './git.svelte'
import { openComposerFocusWindow } from '$lib/focus/composer-focus'
import { scheduleDeferredWork } from '$lib/deferred-work'
import { relativeTimeClock } from '$lib/relative-time.svelte'
import { preloadThreadConversation } from './thread-preload'
import { threadMessages } from './thread-messages.svelte'
import { perfMarkNextPaint, perfSpan } from '$lib/perf-trace'
import { settleSelectedThreadRead } from './selected-thread-read'
import { afterShellPaint, beginThreadOpenWindow } from '$lib/thread-open-window'
import { scopeState } from './scope.svelte'
import { invoke } from '$lib/ipc.svelte'
import { prewarmThreadOven } from '$lib/ovens/oven-prewarm'
import { recentVisits, threadVisitKey } from './recent-visits.svelte'
import type { WorkspaceTourView } from '$lib/guide/guide-stops'

// Thread navigation history is shared with the browser tab visits so the Ctrl+Tab
// switcher can interleave both kinds of surface in one recency order. The keys
// and the persisted list live in `recent-visits.svelte`.
export { threadVisitKey }

export interface JumpTarget {
  id: string
  content: string
  /**
   * True when this row records an app action (an answered question, a retry, a
   * spec apply) rather than an authored message. The history panel draws these
   * in italics.
   */
  isAction?: boolean
  /** First few work-trace snippets of the turn that follows this message. */
  tracePreview?: string[]
}

/** Actions the mounted thread exposes to the history side panel. */
export interface HistoryMessageActions {
  fork: (id: string) => void
  requestDelete: (id: string, content: string, mode: 'down' | 'single' | 'up') => void
  /** A turn is running — destructive history actions are disabled. */
  busy: boolean
  /** Id of the message a fork is being created from, if any. */
  forkingId: string | null
}

export interface SpecAgentResponse {
  id: string
  content: string
  createdAt: number
}

export interface ProjectFileOpenRequest {
  projectId: string
  path: string
  kind: 'file' | 'directory' | 'reveal'
}

export type StudioDocument = 'brainstorm' | 'spec' | 'assignment' | 'audit'

export interface ThreadStudioOpenRequest {
  projectId: string
  threadId: string
  document: StudioDocument
  auditReportId?: string
  auditReportVersion?: number
}

/**
 * How long a thread's process count stays usable without re-reading it.
 *
 * The count is a sidebar badge. Reading it walks the OS process table, and the
 * `agent:processesChanged` broadcast already corrects it while the thread stays
 * open, so this only bounds how stale a reopened thread's badge can be. Thirty
 * seconds covers clicking back and forth between threads, which is the gesture
 * that used to pay a scan per click.
 */
const SOURCE_PROCESS_COUNT_TTL_MS = 30_000

class WorkspaceState {
  /**
   * The thread the conversation pane is showing.
   *
   * This is the selection the click makes, published immediately: it is the one
   * surface the user asked to see, and everything else in the app reads
   * {@link selectedThread}, which follows one task later. The difference is not
   * cosmetic. Svelte applies every reaction to a state change in one flush, in
   * component order, so publishing the selection to the whole app at once meant
   * the sidebar, the dock, the git panel and the board all re-derived and fired
   * their own work *before* the pane that answers the click could mount. On the
   * real app that flush measured 1.4 s for a blank thread: a six millisecond
   * template waiting a second for the rest of the app to finish reacting.
   *
   * The pane is the only reader of this value that has to be current, so it is
   * the only reader given a value that is current.
   */
  paneThread: Thread | null = $state.raw(null)
  /**
   * The open thread as the rest of the app sees it.
   *
   * Published one task after {@link paneThread}, so a click paints its
   * conversation before anything else reacts to the same selection.
   */
  selectedThread: Thread | null = $state(null)
  /**
   * True while the launch's saved thread is still being restored.
   *
   * The conversation pane uses it to hold a neutral surface instead of the
   * Welcome screen: before the restore lands there is no selected thread yet,
   * and flashing "What would you like to work on?" at a user whose conversation
   * is already on its way reads as the app having lost their work.
   */
  restoringLastThread = $state(false)
  /** Project that owns the selected thread (null for standalone chats). */
  activeProject: Project | null = $state(null)
  /** Resolved icon URL for the active project (custom image, SVG icon, or initials). */
  activeProjectIconUrl: string | null = $state(null)
  /** Thread stats for the active project, displayed in the header menu. */
  activeProjectThreadCount = $state(0)
  activeProjectWorkingThreadCount = $state(0)
  /** Signal used by AppHeader to ask Workspace to open the edit modal. */
  projectIdToEdit: string | null = $state(null)
  /** Globally ordered task visits, newest first, independent of project. */
  get recentThreadVisits(): readonly string[] {
    return recentVisits.threadKeys
  }
  /**
   * The thread each content-view family (Projects, Chats, Assistant) was last
   * showing. Switching views restores the family's own thread instead of a
   * single global selection, so leaving Assistant for Projects never costs the
   * project thread that was open, and vice versa. In-memory only: a restart
   * re-selects from the recovery snapshot and the recent-visit list. Undefined
   * means unvisited; null remembers a deliberate close or deletion.
   */
  private contentViewThreadRefs: Record<
    ContentThreadFamily,
    SelectedThreadReference | null | undefined
  > = $state({
    projects: undefined,
    chats: undefined,
    assistant: undefined
  })

  // ─── Terminal ──────────────────────────────────────────────────────────
  /** True only while a view that hosts a terminal panel is mounted. */
  terminalAvailable = $state(false)

  // ─── Spec studio (fed by ThreadView) ───────────────────────────────────
  /** True while the active thread runs in Engineering. */
  specStudioAvailable = $state(false)
  specStudioOpen = $state(false)
  specStudioBusy = $state(false)
  specStudioFormulating = $state(false)
  specStudioError = $state('')
  /** True when the header action is an eligible final-response retry. */
  specStudioRetryable = $state(false)
  specAgentSidebarOpen = $state(false)
  toggleSpecStudio: (() => void) | null = null
  /** Assistant responses shown in the sidebar while reviewing a specification. */
  specAgentResponses: SpecAgentResponse[] = $state([])
  pendingThreadStudioOpen: ThreadStudioOpenRequest | null = $state(null)

  // ─── Navigation (set by App.svelte) ────────────────────────────────────
  navigateToSettings: ((tab?: string) => void) | null = null
  navigateToContent: (() => void) | null = null
  /**
   * Bring the top-level Browser (global browser) view on screen. Registered by
   * App.svelte so a shared surface such as the link context menu can open a page
   * there without owning view navigation.
   */
  navigateToBrowser: (() => void) | null = null
  /**
   * Opens a thread from a notification while preserving the current view:
   * regular project view stays, scope state stays, threads view stays, and
   * chat notifications switch to the chats view.  Registered by App.svelte.
   */
  openThreadFromNotification:
    ((thread: Thread, project: Project, temporaryChatId?: string) => Promise<void>) | null = null
  /**
   * Move the shell to the content view that owns a thread's family, when it is
   * not already there. Registered by App.svelte, because only the shell changes
   * the view, so a module that creates or finds a thread can put it on screen
   * without owning navigation (a quoted passage spun into its own thread, the
   * task manager jumping to a process's thread, a conversation handed off into
   * a project's thread list).
   *
   * A no-op when the view already owns the family, so a project thread opened
   * from Projects or Threads never moves the user off it. Returning to the
   * project family from another view lands on the project-family view the user
   * last used, not always on Projects.
   */
  navigateToThreadView: ((thread: Thread) => void) | null = null

  // ─── Sources (fed by ThreadView) ───────────────────────────────────────
  sources: AgentSource[] = $state([])
  sourceProcessCount = $state(0)
  /**
   * Commands the harness backgrounded for this thread and is still running.
   *
   * The thread's turn is over, so nothing else on screen says work continues;
   * the harness wakes the thread itself when these finish. Read from the same
   * process list the Sources panel shows, filtered to rows the harness owns.
   */
  backgroundCommandCount = $state(0)
  private sourceProcessCountRequestId = 0
  /** Last process count learned per thread, with when it was learned. */
  private processCountsByThread = new Map<
    string,
    { count: number; background: number; readAt: number }
  >()

  /** A thread's process count when it was read recently enough to reuse. */
  private freshProcessCount(
    projectId: string,
    threadId: string
  ): { count: number; background: number } | null {
    const entry = this.processCountsByThread.get(threadVisitKey({ projectId, id: threadId }))
    if (!entry || Date.now() - entry.readAt > SOURCE_PROCESS_COUNT_TTL_MS) return null
    return { count: entry.count, background: entry.background }
  }

  /** How many of these processes are harness-backgrounded commands. */
  private static backgroundCommands(processes: AgentRunningProcess[]): number {
    return processes.filter((process) => process.role === 'background-command').length
  }

  async refreshSourceProcessCount(
    projectId: string,
    threadId: string,
    options: { force?: boolean } = {}
  ): Promise<void> {
    const cached = options.force ? null : this.freshProcessCount(projectId, threadId)
    if (cached !== null) {
      // A count read moments ago is shown as is: reopening the thread you just
      // left must not pay another process scan for an unchanged number. The
      // change broadcast still refreshes it the moment the set actually moves.
      this.sourceProcessCountRequestId += 1
      if (this.selectedThread?.projectId === projectId && this.selectedThread.id === threadId) {
        this.sourceProcessCount = cached.count
        this.backgroundCommandCount = cached.background
      }
      return
    }
    const requestId = ++this.sourceProcessCountRequestId
    try {
      const processes = await invoke('agent:listProcesses', projectId, threadId)
      const background = WorkspaceState.backgroundCommands(processes)
      this.processCountsByThread.set(threadVisitKey({ projectId, id: threadId }), {
        count: processes.length,
        background,
        readAt: Date.now()
      })
      if (
        requestId === this.sourceProcessCountRequestId &&
        this.selectedThread?.projectId === projectId &&
        this.selectedThread.id === threadId
      ) {
        this.sourceProcessCount = processes.length
        this.backgroundCommandCount = background
      }
    } catch {
      if (requestId === this.sourceProcessCountRequestId) {
        this.sourceProcessCount = 0
        this.backgroundCommandCount = 0
      }
    }
  }

  // ─── History (fed by ThreadView) ───────────────────────────────────────
  messageCount = $state(0)
  userMessages: JumpTarget[] = $state([])
  jumpToMessage: ((id: string) => void) | null = null
  loadUserMessageHistory: (() => Promise<void>) | null = null
  historyActions: HistoryMessageActions | null = $state(null)

  /**
   * Remember the thread a content-view family is showing. Called on every open
   * so each view can restore its own thread when the shell returns to it.
   */
  rememberContentViewThread(thread: Thread): void {
    const family = contentThreadFamily(thread)
    const current = this.contentViewThreadRefs[family]
    if (current?.projectId === thread.projectId && current.threadId === thread.id) return
    this.contentViewThreadRefs = {
      ...this.contentViewThreadRefs,
      [family]: { projectId: thread.projectId, threadId: thread.id }
    }
  }

  /** The thread a content-view family was last showing, if any. */
  contentViewThreadRef(family: ContentThreadFamily): SelectedThreadReference | null {
    return this.contentViewThreadRefs[family] ?? null
  }

  contentViewIsEmpty(family: ContentThreadFamily): boolean {
    return this.contentViewThreadRefs[family] === null
  }

  openThread(
    thread: Thread,
    project: Project | null,
    iconUrl?: string | null,
    options: { deferContextPanel?: boolean } = {}
  ): void {
    // One span covers the whole selection path, with a mark at every stage, so a
    // slow open can be attributed to the stage that caused it instead of to
    // "opening a thread" as a single unhelpful number. `cold` is the field that
    // separates a first open from a revisit: the two do different work.
    const openStartedAt = Date.now()
    const span = perfSpan('thread.open', {
      projectId: thread.projectId,
      threadId: thread.id,
      status: thread.status,
      cold: !threadMessages.loaded(thread.projectId, thread.id),
      deferredPanel: options.deferContextPanel === true
    })
    const preloadedBefore = threadMessages.loaded(thread.projectId, thread.id)
    const mark = (name: string, context?: Record<string, string | number | boolean | null>): void =>
      span.mark(name, { atMs: Date.now() - openStartedAt, ...context })
    // The chat composer owns keyboard focus after any thread switch. Open the
    // guard window so sidebar tools re-attaching around the switch (terminal
    // panels, action terminals) never steal focus back from the composer.
    openComposerFocusWindow()
    // Every panel that reacts to this selection (git, checkpoints, the design
    // coordinator, orchestration, processes, citations) now asks for its data
    // after the conversation that was just opened has had its frame, instead of
    // in front of it. Opening a thread is one read, not thirty.
    beginThreadOpenWindow()
    // Start the conversation read in the same tick as the selection, before the
    // conversation view mounts. Every switch path (sidebar click, Ctrl+Tab,
    // notification, restore) then opens against an in-flight load instead of
    // starting one only after mount, which is what made cold switches show
    // "Loading conversation…". The bounded trace read is warmed in the same
    // pass, so a live thread's tail paints instead of arriving seconds later.
    preloadThreadConversation(thread)
    mark('preload')
    // The pane gets the thread now; the rest of the app gets it one task later,
    // after the conversation is on screen (see `paneThread`).
    this.paneThread = thread
    afterShellPaint(() => {
      if (this.paneThread !== thread) return
      this.selectedThread = thread
    })
    // Exactly one transcript is live at a time; the other slots are frozen
    // snapshots that must not be fed events while they are off screen.
    threadMessages.setActive(thread.projectId, thread.id)
    this.activeProject = project
    this.activeProjectIconUrl = iconUrl ?? null
    this.rememberContentViewThread(thread)
    // A count already read for this thread is shown straight away instead of
    // blanking the badge and scanning the process table again.
    const remembered = this.freshProcessCount(thread.projectId, thread.id)
    this.sourceProcessCount = remembered?.count ?? 0
    this.backgroundCommandCount = remembered?.background ?? 0
    // A worker/auditor child opens the coordinator's sidebar context: its own
    // row is the Sr. Engineer, and that is where the coordinator panel is docked.
    // A boot restore defers this: the context panel is a secondary surface, and
    // its reads must never share the moment the restored conversation paints.
    const rowThreadId = activeThreadRowId(thread) ?? thread.id
    rendererRecovery.setSelectedThread(thread.projectId, thread.id)
    // Everything that reacts to the selection without being the conversation is
    // written on the task after the conversation has had its frame. It is one
    // flush: a write here reaches every subscriber - the visit order, the shared
    // relative clock every row stamps its age against, the scope bucket the file
    // manager and terminals follow, the git store, the notice panel, the Oven
    // prewarm - and each of them re-derives and reads, in front of the pane the
    // user asked for. None of it is needed to paint the thread that was clicked.
    // The guard skips the whole block when the reader has already moved on, so a
    // burst of clicks pays for the thread they land on rather than for every one
    // they passed through.
    afterShellPaint(() => {
      if (this.paneThread !== thread) return
      recentVisits.recordThread(thread)
      // Rows stamp their last-activity age against the shared clock, and the
      // row that was just entered is measured against this moment.
      relativeTimeClock.refresh()
      // A thread attached to an Oven opens that Oven's session before the user
      // touches anything: the file tree, Git status and composer read through it
      // on mount.
      prewarmThreadOven(thread)
      // The project's active scope is what the file manager, the terminal and
      // action roots resolve against.
      scopeState.noteProjectBucket(
        thread.projectId,
        thread.scopeBucketId ?? DEFAULT_SCOPE_BUCKET_ID
      )
      // Every open (creation, switch, restore) tells the git store the project is
      // in use, so it refreshes status and the connection-gated PR indicators
      // without polling.
      gitState.notifyThreadOpened(project, thread)
      // Once the conversation is on screen there is nothing left for the notice
      // panel to report, so a read thread never lingers there. The retire is
      // durable, so neither a restart nor a scope reload can rebuild it.
      notificationPanelState.acknowledgeOpenThread(thread)
    })
    mark('deferredReactions', { deferred: true })
    // A panel is a surface beside the conversation, and the conversation is what
    // the user asked to open: activating the dock here mounted its panel in the
    // same flush as the transcript, so the thread waited for a panel it may not
    // even show. It lands on the task after the opened thread's own state is
    // applied, which is also where its own reads start (`thread-open-window`).
    afterShellPaint(() => {
      if (this.paneThread !== thread) return
      contextSidebarState.activateThread(thread.projectId, thread.id, thread.title, rowThreadId)
    })
    mark('contextPanel', { deferred: true })
    // The live process count is a badge, and reading it walks a session's
    // process table. It must never share the switch instant with the
    // conversation mount.
    scheduleDeferredWork('workspace:sourceProcessCount', () => {
      void this.refreshSourceProcessCount(thread.projectId, thread.id)
    })
    span.end('ok')
    // The selection is settled when this returns, which is a different thing
    // from the conversation being on screen. This is the second number.
    perfMarkNextPaint('thread.open.paint', {
      projectId: thread.projectId,
      cold: !preloadedBefore
    })
  }

  /**
   * Open a thread in the view that owns its family, with the composer focused:
   * a chat lands in Chats, an assistant task in Assistant, a project thread in
   * the project-family view the user last used (Projects, Threads or Scoped).
   *
   * Every surface that continues or spins off a conversation goes through here,
   * because opening a thread without moving was how a hand-off from Assistant or
   * Chats selected a thread no visible view could show: the thread was live, and
   * the user was left staring at the view they were already on.
   */
  openThreadInOwningView(thread: Thread, project: Project | null): void {
    // The view move comes first: landing on the target view reconciles which
    // thread it shows (the family's remembered one), and the thread being opened
    // is the deliberate selection that overrides that reconciliation.
    this.navigateToThreadView?.(thread)
    this.openThread(thread, project)
    this.requestFocusComposer()
  }

  /** The project's active scope bucket: the open thread's bucket when it belongs
   *  to that project, else the bucket last selected for it in the scope sidebar.
   *  Drives the file manager, terminal, and action roots so managed-worktree
   *  scopes never fall back to the main project directory. */
  activeScopeBucketIdFor(projectId: string): string {
    if (this.selectedThread?.projectId === projectId) {
      return this.selectedThread.scopeBucketId ?? DEFAULT_SCOPE_BUCKET_ID
    }
    return scopeState.lastBucketForProject(projectId)
  }

  openThreadStudio(
    thread: Thread,
    project: Project | null,
    document: StudioDocument,
    iconUrl?: string | null,
    auditTarget?: { reportId: string; version: number }
  ): void {
    this.pendingThreadStudioOpen = {
      projectId: thread.projectId,
      threadId: thread.id,
      document,
      ...(auditTarget
        ? { auditReportId: auditTarget.reportId, auditReportVersion: auditTarget.version }
        : {})
    }
    this.openThread(thread, project, iconUrl)
  }

  consumeThreadStudioOpen(projectId: string, threadId: string): ThreadStudioOpenRequest | null {
    const request = this.pendingThreadStudioOpen
    if (!request || request.projectId !== projectId || request.threadId !== threadId) return null
    this.pendingThreadStudioOpen = null
    return request
  }

  setActiveProjectIconUrl(url: string | null): void {
    this.activeProjectIconUrl = url
  }

  setActiveProjectStats(total: number, working: number): void {
    this.activeProjectThreadCount = total
    this.activeProjectWorkingThreadCount = working
  }

  openProjectEdit(projectId: string): void {
    this.projectIdToEdit = projectId
  }

  closeProjectEdit(): void {
    this.projectIdToEdit = null
  }

  /** Update the selected thread object in place (e.g. after a status change). */
  updateThread(thread: Thread): void {
    if (this.paneThread?.id === thread.id) {
      // Both surfaces follow: this republishes the row the open conversation is
      // already reading, which is not a selection change and must not wait a
      // task (a lagging row would re-render the pane twice).
      this.paneThread = thread
      this.selectedThread = thread
      if (!thread.settings?.ovenId || thread.settings.ovenId === 'local')
        contextSidebarState.close(`oven:${thread.projectId}:${thread.id}`)
    }
  }

  /**
   * Settle the open thread's read flag without republishing its row.
   *
   * Opening a thread settles its unread badge a moment after the click, and that
   * write used to go through {@link updateThread}: the same thread, but a new
   * object, which every derivation reading the open thread treated as a
   * different thread. Rebuilding the conversation around that new identity was a
   * third of a second of blocking script landing between the click and the first
   * frame   for a field the conversation does not even draw. See
   * `settleSelectedThreadRead` for the rule itself.
   */
  settleSelectedThreadRead(threadId: string, read: boolean): void {
    settleSelectedThreadRead(this.selectedThread, threadId, read)
  }

  /**
   * Point the open conversation at the authoritative row for the same thread.
   *
   * Creating a thread selects an optimistic row and main answers with the row it
   * persisted under the same id, so the conversation does not change   only the
   * row it reads from does. Re-running `openThread` for that answer re-recorded
   * the visit, re-stamped every sidebar row's age, walked the notice list and
   * persisted the selection again, all for a thread the user was already looking
   * at.
   */
  adoptConfirmedThread(thread: Thread): void {
    if (this.paneThread?.id !== thread.id) return
    this.paneThread = thread
    this.selectedThread = thread
  }

  // ─── Keyboard shortcut signals ──────────────────────────────────────────
  /** Incremented to signal Workspace to create a thread in the active project. */
  requestCreateThreadCount = $state(0)
  private consumedCreateThreadRequestCount = 0
  /** Scope bucket to create the next thread in (null = default scope). */
  pendingScopeBucketId: string | null = $state(null)
  /**
   * Incremented to signal ThreadView to refocus the composer it is showing.
   *
   * Focus only: the mounted composer holds the words the user is writing, so a
   * focus request must never rebuild it and re-fill it from the stored draft.
   */
  focusComposerCount = $state(0)

  requestFocusComposer(): void {
    this.focusComposerCount++
  }

  /** Incremented to focus the composer editor in place (no remount). */
  focusComposerEditorCount = $state(0)

  requestFocusComposerEditor(): void {
    this.focusComposerEditorCount++
  }

  requestCreateThread(scopeBucketId?: string): void {
    this.requestCreateThreadCount++
    this.pendingScopeBucketId = scopeBucketId ?? null
  }

  consumeCreateThreadRequest(): boolean {
    if (this.consumedCreateThreadRequestCount === this.requestCreateThreadCount) return false
    this.consumedCreateThreadRequestCount = this.requestCreateThreadCount
    return true
  }

  /** Incremented to signal Workspace to open a fresh standalone chat composer. */
  requestNewChatCount = $state(0)
  private consumedNewChatRequestCount = 0

  requestNewChat(): void {
    this.requestNewChatCount++
  }

  consumeNewChatRequest(): boolean {
    if (this.consumedNewChatRequestCount === this.requestNewChatCount) return false
    this.consumedNewChatRequestCount = this.requestNewChatCount
    return true
  }

  /** Incremented to signal Workspace to create an assistant task. */
  requestAssistantTaskCount = $state(0)
  private consumedAssistantTaskRequestCount = 0

  requestAssistantTask(): void {
    this.requestAssistantTaskCount++
  }

  consumeAssistantTaskRequest(): boolean {
    if (this.consumedAssistantTaskRequestCount === this.requestAssistantTaskCount) return false
    this.consumedAssistantTaskRequestCount = this.requestAssistantTaskCount
    return true
  }

  /** Incremented to signal Workspace to start the new-assistant flow. */
  requestAssistantCount = $state(0)
  private consumedAssistantRequestCount = 0

  requestAssistant(): void {
    this.requestAssistantCount++
  }

  consumeAssistantRequest(): boolean {
    if (this.consumedAssistantRequestCount === this.requestAssistantCount) return false
    this.consumedAssistantRequestCount = this.requestAssistantCount
    return true
  }

  /** Incremented to signal Workspace to toggle its right (context) sidebar. */
  requestToggleContextSidebarCount = $state(0)
  private consumedToggleContextSidebarRequestCount = 0

  requestToggleContextSidebar(): void {
    this.requestToggleContextSidebarCount++
  }

  consumeToggleContextSidebarRequest(): boolean {
    if (this.consumedToggleContextSidebarRequestCount === this.requestToggleContextSidebarCount) {
      return false
    }
    this.consumedToggleContextSidebarRequestCount = this.requestToggleContextSidebarCount
    return true
  }

  /** Cross-project file result that Workspace should reveal in its file sidebar. */
  pendingProjectFileOpen: ProjectFileOpenRequest | null = $state(null)
  requestProjectFileOpenCount = $state(0)
  private consumedProjectFileOpenCount = 0

  requestProjectFileOpen(
    projectId: string,
    path: string,
    kind: 'file' | 'directory' | 'reveal'
  ): void {
    this.pendingProjectFileOpen = { projectId, path, kind }
    this.requestProjectFileOpenCount++
  }

  consumeProjectFileOpenRequest(): ProjectFileOpenRequest | null {
    if (this.consumedProjectFileOpenCount === this.requestProjectFileOpenCount) return null
    this.consumedProjectFileOpenCount = this.requestProjectFileOpenCount
    return this.pendingProjectFileOpen
  }

  /** Incremented to signal ProjectCreateControl to open the add-project dialog. */
  requestAddProjectCount = $state(0)
  private consumedAddProjectRequestCount = 0

  requestAddProject(): void {
    this.requestAddProjectCount++
  }

  consumeAddProjectRequest(): boolean {
    if (this.consumedAddProjectRequestCount === this.requestAddProjectCount) return false
    this.consumedAddProjectRequestCount = this.requestAddProjectCount
    return true
  }

  /** A view asked for its own tour, from that view's empty state or the command
   *  palette. Value-carrying like `requestProjectFileOpen`: the requested view
   *  *is* the request, so one slot plus a count is the whole handshake. */
  pendingViewTour: WorkspaceTourView | null = $state(null)
  requestViewTourCount = $state(0)
  private consumedViewTourRequestCount = 0

  requestViewTour(view: WorkspaceTourView): void {
    this.pendingViewTour = view
    this.requestViewTourCount++
  }

  consumeViewTourRequest(): WorkspaceTourView | null {
    if (this.consumedViewTourRequestCount === this.requestViewTourCount) return null
    this.consumedViewTourRequestCount = this.requestViewTourCount
    return this.pendingViewTour
  }

  /** Thread ids that had a user message this session. The centered composer
   *  head start never returns for these — even if the messages are deleted —
   *  so it never interrupts a user mid-thought. Session-scoped by design:
   *  after a restart an empty thread is a fresh start again. */
  headStartUsedThreadIds: SvelteSet<string> = new SvelteSet<string>()

  markThreadHeadStartUsed(threadId: string): void {
    this.headStartUsedThreadIds.add(threadId)
  }

  /** Thread ids created this session while the user was on the empty state
   *  (no existing thread open): a new thread requested for a project, or a
   *  newly added project landing in its first thread. These open with the
   *  vertical centered composer head start even when the project already
   *  holds other threads. Threads derived from an existing thread (fork,
   *  continue-in-project, new thread while a thread was open) never enter
   *  this set, so they stay docked. Session-scoped like headStartUsed. */
  freshEmptyStateThreadIds: SvelteSet<string> = new SvelteSet<string>()

  markThreadFreshFromEmptyState(threadId: string): void {
    this.freshEmptyStateThreadIds.add(threadId)
  }

  /** A project added externally (e.g. from Scope view) that Workspace needs to pick up. */
  pendingAddedProject: Project | null = $state(null)

  clearThread(rememberEmpty = true): void {
    if (rememberEmpty && this.selectedThread) {
      // Closing or deleting remembers the family's empty view. Recent visits
      // must not turn that deliberate deselection into another open thread.
      const family = contentThreadFamily(this.selectedThread)
      this.contentViewThreadRefs = { ...this.contentViewThreadRefs, [family]: null }
    }
    this.sourceProcessCountRequestId += 1
    this.paneThread = null
    this.selectedThread = null
    // Nothing is on screen, so no transcript stays live and no frozen slot is
    // kept: the reader is not coming back to any of them from here.
    threadMessages.setActive(null, null)
    this.activeProject = null
    this.activeProjectIconUrl = null
    contextSidebarState.deactivateThread()
    this.sources = []
    this.sourceProcessCount = 0
    this.messageCount = 0
    this.userMessages = []
    this.jumpToMessage = null
    this.loadUserMessageHistory = null
    this.historyActions = null
    this.specStudioAvailable = false
    this.specStudioOpen = false
    this.pendingThreadStudioOpen = null
    this.specStudioBusy = false
    this.specStudioFormulating = false
    this.specStudioError = ''
    this.specStudioRetryable = false
    this.specAgentSidebarOpen = false
    this.toggleSpecStudio = null
    this.specAgentResponses = []
    rendererRecovery.clearSelectedThread()
  }
}

/**
 * Check whether a thread update would change its position in the sort/slice order.
 * Position-relevant fields: status, read, pinned, sortOrder, lastActivity (with 50ms tolerance).
 */
export function wouldThreadChangePosition(prev: Thread, next: Thread): boolean {
  if (prev.status !== next.status) return true
  if (prev.read !== next.read) return true
  if (prev.pinned !== next.pinned) return true
  if (prev.sortOrder !== next.sortOrder) return true
  if (prev.scopeBucketId !== next.scopeBucketId) return true
  if (Math.abs(prev.lastActivity - next.lastActivity) > 50) return true
  return false
}

/**
 * Manual positions override recency in either direction. Activity clears the
 * anchor in persistence, returning the thread to ordinary recency ordering.
 * Shared by the sidebar sorters and the drop handler's neighbor calculation.
 */
export function threadOrderKey(thread: Thread): number {
  return thread.sortOrder ?? thread.lastActivity
}

export function threadSort(
  a: Thread,
  b: Thread,
  draftThreadKeys?: ReadonlySet<string> | null
): number {
  // Bookmarks belong at the head of their project strip, ahead of unsent drafts.
  if (a.bookmarked !== b.bookmarked) return a.bookmarked ? -1 : 1
  // Unsent drafts and the empty "New Thread" placeholder stay pinned at the top.
  const aDraft = draftThreadKeys?.has(threadVisitKey(a)) ?? false
  const bDraft = draftThreadKeys?.has(threadVisitKey(b)) ?? false
  if (aDraft !== bDraft) return aDraft ? -1 : 1
  if (a.status === 'created' && b.status !== 'created') return -1
  if (b.status === 'created' && a.status !== 'created') return 1
  // Order by the explicit position, falling back to last activity.
  const aKey = threadOrderKey(a)
  const bKey = threadOrderKey(b)
  if (aKey !== bKey) return bKey - aKey
  return a.id.localeCompare(b.id)
}

/**
 * Sort for pinned threads. Pin order is authoritative and shared across every
 * surface: newest-pinned first, with a manual drag-reorder (which rewrites
 * pinned_at) as the only override. Threads with unsent draft content float to
 * the top so they are never buried.
 */
export function pinnedThreadSort(
  a: Thread,
  b: Thread,
  draftThreadKeys?: ReadonlySet<string> | null
): number {
  const aDraft = draftThreadKeys?.has(threadVisitKey(a)) ?? false
  const bDraft = draftThreadKeys?.has(threadVisitKey(b)) ?? false
  if (aDraft !== bDraft) return aDraft ? -1 : 1
  const aAt = a.pinnedAt ?? -1
  const bAt = b.pinnedAt ?? -1
  if (aAt !== bAt) return bAt - aAt
  const activityDiff = b.lastActivity - a.lastActivity
  if (activityDiff !== 0) return activityDiff
  return a.id.localeCompare(b.id)
}

export function threadStatusSortKey(
  t: Thread,
  draftThreadKeys?: ReadonlySet<string> | null
): number {
  if (draftThreadKeys?.has(threadVisitKey(t))) return -1
  // Unsent drafts and the empty "New Thread" placeholder stay at the very top.
  if (t.status === 'created') return 0
  // To-do stays at the top; done always sinks to the bottom; everything in
  // between (working, spec, error, needs attention, ...) is one pool ordered
  // by {@link threadOrderKey}   last action wins, unless the user dropped the
  // row somewhere. Read state and project never influence the order. Ties
  // inside a bucket are broken by the same key in threadStatusSort.
  if (threadStatusPolicy(t.status).scopeSlice === 'done') return 2
  return 1
}

/**
 * Threads view sort: to-do first, then last activity inside the bucket, done
 * last. The bucket outranks everything: a manual drag reorders rows inside the
 * bucket the thread's status puts it in, never across buckets, because the
 * status is what decides where a row belongs at all.
 */
export function threadStatusSort(
  a: Thread,
  b: Thread,
  draftThreadKeys?: ReadonlySet<string> | null
): number {
  const ka = threadStatusSortKey(a, draftThreadKeys)
  const kb = threadStatusSortKey(b, draftThreadKeys)
  if (ka !== kb) return ka - kb
  // A bookmarked row heads the status it is in. A bookmark never lifts a thread
  // out of that status   it keeps the row at the top of it (see
  // {@link splitTimelineThreads}), so the group it lands in is the group it
  // would have been in unpinned, with the bookmarked rows leading it.
  if (a.bookmarked !== b.bookmarked) return a.bookmarked ? -1 : 1
  // Same anchor rule as the project folders' sort, so a dropped row holds the
  // slot the user put it in until newer activity or another drop moves it.
  const aKey = threadOrderKey(a)
  const bKey = threadOrderKey(b)
  if (aKey !== bKey) return bKey - aKey
  return a.id.localeCompare(b.id)
}

/**
 * Whether a thread draws in the Threads view's pinned block.
 *
 * The one place this question is answered, because two callers ask it: the
 * split below and the workspace's single-pass list builder. They diverged once
 * already   the builder sent a plain pin to the Projects view's pinned section
 * and never reached the timeline's   and the Threads view lost every pin the
 * user had made with the pin action.
 */
export function isTimelinePinned(thread: Thread): boolean {
  return thread.pinned && !thread.bookmarked
}

/**
 * The Threads timeline as the two lists it draws: the pinned rows that open it,
 * and every row that carries its own status below them.
 *
 * A bookmarked thread is pinned in the database   that is what keeps it out of
 * the automatic cleanup   but it is not a pin to the reader. It stays in the
 * status it is in, at the head of it (see {@link threadStatusSort}), and the
 * Projects view keeps it at the head of its project's own strip. Only a plain
 * pin, the one the user made with the pin action, leaves its status for the
 * pinned section.
 */
export function splitTimelineThreads(
  threads: readonly Thread[],
  draftThreadKeys?: ReadonlySet<string> | null
): { pinned: Thread[]; statusListed: Thread[] } {
  const pinned: Thread[] = []
  const statusListed: Thread[] = []
  for (const thread of threads) {
    if (isTimelinePinned(thread)) pinned.push(thread)
    else statusListed.push(thread)
  }
  pinned.sort((a, b) => pinnedThreadSort(a, b, draftThreadKeys))
  statusListed.sort((a, b) => threadStatusSort(a, b, draftThreadKeys))
  return { pinned, statusListed }
}

/**
 * Find a thread that is still in 'created' status and has no draft content
 * in the given project + scope bucket. Returns undefined if none exists.
 */
export function findEmptyNewThread(
  threads: Thread[],
  projectId: string,
  scopeBucketId: string | undefined
): Thread | undefined {
  return threads.find((t) => {
    if (t.projectId !== projectId) return false
    if (t.status !== 'created') return false
    const thisBucket = t.scopeBucketId ?? DEFAULT_SCOPE_BUCKET_ID
    const targetBucket = scopeBucketId ?? DEFAULT_SCOPE_BUCKET_ID
    if (thisBucket !== targetBucket) return false
    // A thread is only "empty" when it holds no draft, staged, or queued
    // content. A brand-new thread with a message scheduled behind other
    // threads (start-after) must not be reused as a blank New Thread — it
    // needs to stay put so the user can start a fresh one.
    if (rendererRecovery.hasDraftContent(projectId, t.id)) return false
    return true
  })
}

export const workspaceState = new WorkspaceState()

bindOvenRootThread(() => workspaceState.selectedThread)
