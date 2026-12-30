import { feature } from '$lib/feature-registry'
import { invoke } from '$lib/ipc.svelte'
import { messageId } from '$shared/id'
import type { DisplaySourceKind } from '$shared/ipc/display'

/** A picked target, on its way to becoming a display tab. */
export interface DisplayTarget {
  kind: DisplaySourceKind
  sourceId: string
  label: string
  /** The target's own mark, when the platform gave one (a window's app icon). */
  iconUrl?: string
}

import { agentRuns } from './agent-runs.svelte'
import { conversationAttention } from './conversation-attention.svelte'
import { threadMessages } from './thread-messages.svelte'
import { temporaryChatUnread } from './temporary-chat-unread.svelte'
import { recentVisits } from './recent-visits.svelte'
import { rendererRecovery } from './renderer-recovery.svelte'
import { gitState } from './git.svelte'
import { subagentTaskLabel } from '$lib/subagent-presentation'
import {
  contextKey,
  PROJECT_TAB_KINDS,
  sameSubagentActivity,
  TEMPORARY_CHAT_INACTIVITY_MS,
  type ContextSidebarTab,
  type DisplayContextTab,
  type FilesContextTab,
  type MemorySection,
  type ProjectSidebarContext,
  type SubagentContextTab,
  type TemporaryChatContextTab,
  type TemporaryChatMode,
  type TerminalContextTab,
  type TerminalPlacement,
  type ThreadSidebarContext
} from './context-sidebar-types'
import { usesThreadWorkspaceMount } from '$shared/types'
import type { AgentSubagentActivity, AgentPart, ThreadSettings } from '$shared/types'

/** The device one docked display tab is mirroring, with the thread that owns it. */
export interface MirroredDisplay {
  tabId: string
  kind: DisplaySourceKind
  sourceId: string
  threadId: string
  projectId: string
}

/**
 * Host access the tab-context controller needs from the sidebar store. The
 * controller owns the per-thread and per-project tab contexts; the store owns
 * the active identities, browser visibility, notifications, and terminal
 * placement.
 */
export interface SidebarTabContextsHost {
  activeProjectId(): string | null
  activeThreadId(): string | null
  /**
   * The conversation a thread's surfaces belong to (see
   * `conversationScopeId`). An assistant's threads share the assistant, a
   * standalone chat or assistant-less task owns its own, and a project's
   * threads share the project. The sidebar store holds no thread rows, so the
   * workspace resolves this one identity.
   */
  threadScopeId(projectId: string, threadId: string): string
  terminalPlacement(): TerminalPlacement
  hideBrowserForFocus(): void
  clearNotifications(): void
}

/**
 * Per-thread and per-project sidebar tab contexts.
 *
 * Owns the tab lists, the per-kind active ids, terminal sequence, the thread
 * note tab lifecycle, temporary side-chat tabs (including their expiry
 * timers), and the sub-agent tab registry. The store remains the composition
 * root and orchestrates browser tabs, notifications, and active identities.
 */
export class SidebarTabContexts {
  private contexts: Record<string, ThreadSidebarContext> = $state({})
  private projectContexts: Record<string, ProjectSidebarContext> = $state({})
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  private temporaryChatExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly host: SidebarTabContextsHost) {}

  get activeContext(): ThreadSidebarContext | null {
    const activeProjectId = this.host.activeProjectId()
    const activeThreadId = this.host.activeThreadId()
    if (!activeProjectId || activeThreadId === null) return null
    return this.contexts[contextKey(activeProjectId, activeThreadId)] ?? null
  }

  get activeProjectContext(): ProjectSidebarContext | null {
    const activeProjectId = this.host.activeProjectId()
    if (!activeProjectId) return null
    return (
      this.projectContexts[this.projectContextKey(activeProjectId, this.host.activeThreadId())] ??
      null
    )
  }

  contextFor(projectId: string, threadId: string): ThreadSidebarContext | null {
    return this.contexts[contextKey(projectId, threadId)] ?? null
  }

  projectContextFor(projectId: string, threadId?: string | null): ProjectSidebarContext | null {
    return this.projectContexts[this.projectContextKey(projectId, threadId ?? null)] ?? null
  }

  activeTabIdForKind(
    kind: ContextSidebarTab['kind']
  ): Partial<Record<ContextSidebarTab['kind'], string>> | null {
    if (PROJECT_TAB_KINDS.has(kind)) return this.activeProjectContext?.activeTabIds ?? null
    return this.activeContext?.activeTabIds ?? null
  }

  /** Resolve a live temporary-chat tab without passing its mutable proxy
   *  through a component prop. The sidebar store remains the sole owner. The
   *  lookup spans every thread context, not just the active one, because the
   *  global browser's agent side chats live in their own reserved context while
   *  a project thread may be the active one. */
  temporaryChatTab(tabId: string): TemporaryChatContextTab | null {
    for (const context of Object.values(this.contexts)) {
      const tab = context.tabs.find((candidate) => candidate.id === tabId)
      if (tab?.kind === 'temporary-chat') return tab
    }
    return null
  }

  /** Temporary (side) chat tabs hanging off one thread, in open order. A
   *  thread row reads this to mark that a side chat exists for its thread. */
  temporaryChatsFor(projectId: string, threadId: string): TemporaryChatContextTab[] {
    const tabs = this.contexts[contextKey(projectId, threadId)]?.tabs
    if (!tabs) return []
    return tabs.filter((tab): tab is TemporaryChatContextTab => tab.kind === 'temporary-chat')
  }

  ensureContext(projectId: string, threadId: string): ThreadSidebarContext {
    const key = contextKey(projectId, threadId)
    const existing = this.contexts[key]
    if (existing) return existing
    const context: ThreadSidebarContext = {
      projectId,
      threadId,
      tabs: [],
      activeTabIds: {}
    }
    this.contexts[key] = context
    return this.contexts[key]
  }

  /**
   * The key one project's sidebar tabs live under.
   *
   * A real project's threads share its workspace, so they share one context and
   * a file the user opened in one thread is still open in the next. A hidden
   * conversation container (the inbox, the assistant space, the global browser)
   * is different: it is one project holding many independent conversations whose
   * file trees mount different directories, so every conversation owns its own
   * context and never sees another conversation's file tabs.
   */
  private projectContextKey(projectId: string, threadId: string | null): string {
    if (!usesThreadWorkspaceMount(projectId)) return projectId
    const scopeId = threadId ? this.host.threadScopeId(projectId, threadId) : ''
    return scopeId ? `${projectId}::${scopeId}` : projectId
  }

  /** Every context holding one project's tabs. For a conversation container that
   *  is only the conversation on screen: a rename or a pin belongs to the files
   *  the user is looking at, and the same relative path exists in another
   *  assistant's own directory. */
  private projectContextViews(projectId: string): ProjectSidebarContext[] {
    if (!usesThreadWorkspaceMount(projectId)) return Object.values(this.projectContexts)
    const context =
      this.projectContexts[this.projectContextKey(projectId, this.host.activeThreadId())]
    return context ? [context] : []
  }

  ensureProjectContext(projectId: string, threadId?: string | null): ProjectSidebarContext {
    const key = this.projectContextKey(projectId, threadId ?? null)
    const existing = this.projectContexts[key]
    if (existing) return existing
    // A conversation entering the region for the first time inherits the region
    // the user just left in this project: which tool the sidebar was showing and
    // whether it was open at all. Where the tool's content goes per conversation
    // is `ensureActiveThreadPanel`'s job. A real project has one context, so
    // there is nothing to inherit.
    const region = this.siblingRegion(projectId)
    const context: ProjectSidebarContext = {
      projectId,
      tabs: [],
      activeKind: region?.activeKind ?? null,
      activeTabIds: {},
      terminalActiveTabId: null,
      visible: region?.visible ?? false,
      terminalDockOpen: region?.terminalDockOpen ?? false,
      terminalSequence: 0
    }
    this.projectContexts[key] = context
    return this.projectContexts[key]
  }

  /** The region an existing conversation of the same project is showing, which
   *  a conversation entering for the first time carries over. */
  private siblingRegion(projectId: string): ProjectSidebarContext | null {
    let fallback: ProjectSidebarContext | null = null
    for (const context of Object.values(this.projectContexts)) {
      if (context.projectId !== projectId) continue
      if (context.visible && context.activeKind) return context
      fallback ??= context
    }
    return fallback
  }

  rebindProjectTabs(projectId: string, threadId: string): void {
    const context = this.ensureProjectContext(projectId, threadId)
    for (const tab of context.tabs) {
      // The knowledge panel's thread is its own anchor task, not "the current
      // thread": re-targeting it would let an assistant-less panel turn into
      // whichever assistant the user selected next. Its assistant id is the panel's
      // identity, so it stays put while every other project tab follows the
      // active thread.
      if ('threadId' in tab && tab.kind !== 'assistant-knowledge' && tab.kind !== 'display') {
        tab.threadId = threadId
      }
    }
  }

  ensureActiveThreadPanel(projectId: string, threadId: string, threadTitle?: string): void {
    const project = this.ensureProjectContext(projectId, threadId)
    const kind = project.activeKind
    if (!project.visible || !kind) return
    if (PROJECT_TAB_KINDS.has(kind)) {
      this.ensureProjectPanel(projectId, threadId, kind)
      return
    }
    const thread = this.ensureContext(projectId, threadId)
    const existing = thread.tabs.filter((tab) => tab.kind === kind).at(-1)
    if (existing) {
      this.focusInContext(thread, thread.activeTabIds[kind] ?? existing.id)
      return
    }
    // Panels bound to live thread-scoped sessions/content (temporary chat,
    // sub-agents, coordinator) cannot be produced with meaningful data for a
    // thread that never opened them, so there is no tab to focus here. Activate
    // the project's own panel in place instead: clearing `visible` would unmount
    // the whole region and every project-scoped panel it hosts (the keep-mounted
    // Git panel above all) for a thread that has nothing to do with them, and
    // the region would then rebuild from scratch on the way back. Assigning the
    // project panel directly also leaves the browser and notifications regions
    // exactly as the user had them   only `visible` without a project panel to
    // show actually closes the sidebar. Returning to a thread that owns the
    // thread-scoped panel restores it via the `existing` branch above.
    if (kind === 'coordinator' || kind === 'temporary-chat' || kind === 'subagent') {
      const projectTab = project.tabs
        .filter((tab) => tab.kind !== 'terminal' || this.host.terminalPlacement() !== 'bottom')
        .at(-1)
      if (!projectTab) {
        project.visible = false
        return
      }
      project.activeKind = projectTab.kind
      project.activeTabIds[projectTab.kind] = projectTab.id
      project.visible = true
      return
    }
    if (kind === 'diff') this.openDiff(projectId, threadId)
    else if (kind === 'sources') this.openSources(projectId, threadId)
    else if (kind === 'debugger') this.openDebugger(projectId, threadId)
    else if (kind === 'thread-note' && threadTitle)
      this.openThreadNote(projectId, threadId, threadTitle)
  }

  /**
   * Carry the region's active project tool over to the conversation now on
   * screen.
   *
   * A real project's threads share one context, so the tool the user had open is
   * already there and this is a no-op. A hidden conversation container gives each
   * conversation its own context, so the conversation being entered may have no
   * tab of that kind yet. The tools that cost nothing to open are opened for it,
   * which is what keeps the sidebar where the user left it while showing that
   * conversation's own files. A terminal, cloud-deployment list, memory section or
   * assistant knowledge panel is deliberately never opened on someone's behalf (a
   * terminal would spawn a shell, and the rest need an anchor only their own
   * opener knows), so the region closes instead of showing a panel for a
   * conversation that is not on screen.
   */
  private ensureProjectPanel(
    projectId: string,
    threadId: string,
    kind: ContextSidebarTab['kind']
  ): void {
    if (!usesThreadWorkspaceMount(projectId)) return
    const context = this.ensureProjectContext(projectId, threadId)
    if (kind === 'display') this.adoptProjectDisplayTabs(projectId, context)
    const existing = context.tabs.filter((tab) => tab.kind === kind).at(-1)
    if (existing) {
      context.activeKind = kind
      context.activeTabIds[kind] = context.activeTabIds[kind] ?? existing.id
      context.visible = true
      return
    }
    if (kind === 'files') this.openFiles(projectId, threadId)
    else if (kind === 'git') this.openGit(projectId, threadId)
    else if (kind === 'actions') this.openActions(projectId, threadId)
    else context.visible = false
  }

  /**
   * Bring this project's display tabs into the conversation now on screen.
   *
   * A display tab mirrors a device, and a device belongs to the project rather
   * than to one conversation. A hidden conversation container keeps a tab
   * context per conversation, so leaving the conversation that opened the mirror
   * used to leave the tab behind in it: the dock closed on the way in, the stage
   * unmounted, and the device stopped being captured until the person found that
   * conversation again. Moving the tab keeps one capture per device, and the tab
   * keeps the thread that owns the mirror, which is what the row's mark reads.
   */
  private adoptProjectDisplayTabs(projectId: string, context: ProjectSidebarContext): void {
    for (const other of Object.values(this.projectContexts)) {
      if (other === context || other.projectId !== projectId) continue
      const moved = other.tabs.filter((tab) => tab.kind === 'display')
      if (moved.length === 0) continue
      const activeId = other.activeTabIds.display
      other.tabs = other.tabs.filter((tab) => tab.kind !== 'display')
      if (other.activeKind === 'display') other.visible = false
      const known = context.tabs.map((tab) => tab.id)
      const additions = moved.filter((tab) => !known.includes(tab.id))
      if (additions.length > 0) context.tabs = [...context.tabs, ...additions]
      if (context.activeTabIds.display === undefined && activeId !== undefined) {
        context.activeTabIds.display = activeId
      }
    }
  }

  /** Focus an existing tab in its owning project or thread context. */
  focusTab(id: string): void {
    const project = this.activeProjectContext
    if (project?.tabs.some((tab) => tab.id === id)) {
      this.focusInProjectContext(project, id)
      return
    }
    const thread = this.activeContext
    if (thread) this.focusInContext(thread, id)
  }

  /** Close one tab in its owning project or thread context. */
  closeContextTab(id: string): void {
    const project = this.activeProjectContext
    const thread = this.activeContext
    const context = project?.tabs.some((tab) => tab.id === id) ? project : thread
    if (!context) return
    const index = context.tabs.findIndex((tab) => tab.id === id)
    if (index < 0) return
    const tab = context.tabs[index]
    if (tab.kind === 'temporary-chat') {
      this.clearTemporaryChatExpiry(tab.temporaryChatId)
      temporaryChatUnread.clear(tab.projectId, tab.threadId, tab.temporaryChatId)
      // A closed side chat can no longer answer its blocked request.
      conversationAttention.clear(tab.projectId, tab.temporaryChatId)
    }
    const closedKind = tab.kind
    context.tabs = context.tabs.filter((candidate) => candidate.id !== id)
    if (closedKind === 'terminal' || closedKind === 'files' || closedKind === 'browser') {
      recentVisits.forgetPanelTab(id)
    }
    const replacement = context.tabs.filter((candidate) => candidate.kind === closedKind).at(-1)
    context.activeTabIds[closedKind] = replacement?.id
    if ('terminalActiveTabId' in context && closedKind === 'terminal') {
      context.terminalActiveTabId = replacement?.id ?? null
    }
    if (project?.activeKind === closedKind && !replacement) {
      project.visible = false
    }
  }

  reorderContextTab(id: string, targetId: string, position: 'before' | 'after'): void {
    const project = this.activeProjectContext
    const thread = this.activeContext
    const context = project?.tabs.some((tab) => tab.id === id && tab.kind !== 'notifications')
      ? project
      : thread
    if (!context) return
    const fromIndex = context.tabs.findIndex((tab) => tab.id === id)
    const toIndex = context.tabs.findIndex((tab) => tab.id === targetId)
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return
    const ordered = [...context.tabs]
    const [moved] = ordered.splice(fromIndex, 1)
    const adjustedTarget = ordered.findIndex((tab) => tab.id === targetId)
    ordered.splice(position === 'before' ? adjustedTarget : adjustedTarget + 1, 0, moved)
    context.tabs = ordered
  }

  /** Opened from the dock rail's Files icon. Reveals whatever file panel was
   *  last in focus instead of always jumping to the empty "Open file"
   *  browser tab, hiding the sidebar must not lose the file the user was
   *  looking at. The browser tab only ever appears when no file has been
   *  opened yet. */
  openFiles(projectId: string, threadId: string): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const filesTabs = context.tabs.filter((tab) => tab.kind === 'files')
    if (filesTabs.length > 0) {
      const activeTab = context.tabs.find((tab) => tab.id === context.activeTabIds.files)
      const target = activeTab?.kind === 'files' ? activeTab.id : filesTabs.at(-1)!.id
      this.focusInProjectContext(context, target)
      return
    }
    const id = `files:${projectId}:browser`
    this.openProject(context, {
      id,
      kind: 'files',
      title: 'Open file',
      projectId,
      threadId,
      fileTabId: null,
      path: null,
      preview: false
    })
  }

  openProjectFile(
    projectId: string,
    threadId: string,
    fileTabId: string,
    path: string,
    preview = false
  ): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const id = `files:${projectId}:${fileTabId}`
    const existingIndexes = context.tabs.reduce<number[]>((indexes, tab, index) => {
      if (tab.id === id) indexes.push(index)
      return indexes
    }, [])
    const existingIndex = existingIndexes[0]
    if (existingIndex !== undefined) {
      const existing = context.tabs[existingIndex]
      if (existing.kind === 'files') existing.preview = preview
      if (existingIndexes.length > 1) {
        context.tabs = context.tabs.filter((tab, index) => tab.id !== id || index === existingIndex)
      }
      this.focusInProjectContext(context, id)
      return
    }
    const browserIndex = context.tabs.findIndex(
      (tab) => tab.kind === 'files' && tab.fileTabId === null
    )
    if (browserIndex >= 0 && context.activeTabIds.files === context.tabs[browserIndex]?.id) {
      context.tabs[browserIndex] = {
        id,
        kind: 'files',
        title: path.split('/').at(-1) ?? path,
        projectId,
        threadId,
        fileTabId,
        path,
        preview
      }
      context.activeTabIds.files = id
      context.activeKind = 'files'
      context.visible = true
      this.host.clearNotifications()
      return
    }
    this.openProject(context, {
      id,
      kind: 'files',
      title: path.split('/').at(-1) ?? path,
      projectId,
      threadId,
      fileTabId,
      path,
      preview
    })
  }

  updateProjectFileMapping(
    projectId: string,
    previousFileTabId: string,
    nextFileTabId: string,
    nextPath: string
  ): void {
    for (const context of this.projectContextViews(projectId)) {
      const tab = context.tabs.find(
        (t) => t.kind === 'files' && t.projectId === projectId && t.fileTabId === previousFileTabId
      )
      if (!tab || tab.kind !== 'files') continue
      tab.fileTabId = nextFileTabId
      tab.title = nextPath.split('/').at(-1) ?? nextPath
      tab.path = nextPath
    }
  }

  /** Rewrite a sidebar tab's file mapping. Returns whether any tab was remapped
   *  so callers can fall back to opening a fresh sidebar tab when the workspace
   *  tab has no matching sidebar tab anymore (e.g. after the tab was closed). */
  remapProjectFile(
    projectId: string,
    previousFileTabId: string,
    nextFileTabId: string,
    nextPath: string,
    preview: boolean,
    /** False for bulk remaps (e.g. a directory rename touching many open
     *  tabs at once), those shouldn't fight over which tab ends up
     *  focused. True for a remap that represents the user looking at this
     *  file right now (a preview replacing another preview). */
    focus: boolean
  ): boolean {
    for (const context of this.projectContextViews(projectId)) {
      const index = context.tabs.findIndex(
        (tab) =>
          tab.kind === 'files' && tab.projectId === projectId && tab.fileTabId === previousFileTabId
      )
      if (index < 0) continue
      const previous = context.tabs[index]
      if (previous.kind !== 'files') continue
      const nextId = `files:${projectId}:${nextFileTabId}`
      context.tabs[index] = {
        ...previous,
        id: nextId,
        title: nextPath.split('/').at(-1) ?? nextPath,
        fileTabId: nextFileTabId,
        path: nextPath,
        preview
      }
      if (focus) {
        context.activeTabIds.files = nextId
        context.activeKind = 'files'
        context.visible = true
        this.host.clearNotifications()
      } else if (context.activeTabIds.files === previous.id) {
        context.activeTabIds.files = nextId
      }
      return true
    }
    return false
  }

  /** Stop rendering a file tab as a preview (italicised), used when the user
   *  starts editing it, which pins the tab. */
  pinProjectFile(projectId: string, fileTabId: string): void {
    for (const context of this.projectContextViews(projectId)) {
      for (const tab of context.tabs) {
        if (
          tab.kind === 'files' &&
          tab.projectId === projectId &&
          tab.fileTabId === fileTabId &&
          tab.preview
        ) {
          tab.preview = false
        }
      }
    }
  }

  closeProjectFile(projectId: string, fileTabIds: ReadonlySet<string>): void {
    for (const context of this.projectContextViews(projectId)) {
      // eslint-disable-next-line svelte/prefer-svelte-reactivity
      const closingIds = new Set(
        context.tabs
          .filter(
            (tab) =>
              tab.kind === 'files' &&
              tab.projectId === projectId &&
              tab.fileTabId !== null &&
              fileTabIds.has(tab.fileTabId)
          )
          .map((tab) => tab.id)
      )
      if (closingIds.size === 0) continue
      context.tabs = context.tabs.filter((tab) => !closingIds.has(tab.id))
      if (!context.tabs.some((tab) => tab.kind === 'files')) {
        const activeProjectId = this.host.activeProjectId()
        const browser: FilesContextTab = {
          id: `files:${context.projectId}:browser`,
          kind: 'files',
          title: 'Open file',
          projectId: context.projectId,
          threadId: activeProjectId === context.projectId ? (this.host.activeThreadId() ?? '') : '',
          fileTabId: null,
          path: null,
          preview: false
        }
        context.tabs = [...context.tabs, browser]
      }
      if (context.activeTabIds.files && closingIds.has(context.activeTabIds.files)) {
        context.activeTabIds.files = context.tabs.filter((tab) => tab.kind === 'files').at(-1)?.id
      }
    }
  }

  /** `checkpointId`/`revealPath` are `undefined` (omitted) for a plain
   *  reopen, the dock rail's toggle calls this with no reveal target and
   *  must not clobber whatever checkpoint the user already had selected.
   *  `null` is only meaningful when explicitly passed, e.g. to clear a
   *  reveal. Without this distinction every dock-icon toggle reset the tab
   *  back to its defaults, which is what made the panel look like it never
   *  remembered anything and re-fetched from scratch every time. */
  openDiff(
    projectId: string,
    threadId: string,
    checkpointId?: string | null,
    revealPath?: string | null
  ): void {
    const context = this.ensureContext(projectId, threadId)
    const id = `diff:${projectId}:${threadId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing?.kind === 'diff') {
      if (checkpointId !== undefined) existing.checkpointId = checkpointId
      if (revealPath !== undefined) {
        existing.revealPath = revealPath
        existing.revealNonce += 1
      }
      this.focusInContext(context, id)
      return
    }
    this.open(context, {
      id,
      kind: 'diff',
      title: 'Changes',
      projectId,
      threadId,
      checkpointId: checkpointId ?? null,
      revealPath: revealPath ?? null,
      revealNonce: 1
    })
  }

  openOven(projectId: string, threadId: string): void {
    const context = this.ensureContext(projectId, threadId)
    const id = `oven:${projectId}:${threadId}`
    if (context.tabs.some((tab) => tab.id === id)) this.focusInContext(context, id)
    else this.open(context, { id, kind: 'oven', title: 'Oven', projectId, threadId })
  }

  openSources(projectId: string, threadId: string): void {
    const context = this.ensureContext(projectId, threadId)
    const id = `sources:${projectId}:${threadId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing) {
      this.focusInContext(context, id)
      return
    }
    this.open(context, {
      id,
      kind: 'sources',
      title: 'Sources',
      projectId,
      threadId
    })
  }

  openGit(projectId: string, threadId: string): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const id = `git:${projectId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing) {
      if (existing.kind === 'git') existing.threadId = threadId
      this.focusInProjectContext(context, id)
    } else {
      this.openProject(context, {
        id,
        kind: 'git',
        title: 'Git',
        projectId,
        threadId
      })
    }
    // Opening the git panel is an event-driven refresh trigger: the store
    // re-reads local status and the connection-gated PR indicators so the
    // panel never shows data older than the moment it was opened. The remote
    // fetch is not this click's job - opening the project already started it
    // (and outside the stale window there is nothing to redo).
    gitState.notifyGitPanelOpened(projectId)
  }

  openActions(projectId: string, threadId: string): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const id = `actions:${projectId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing) {
      if (existing.kind === 'actions') existing.threadId = threadId
      this.focusInProjectContext(context, id)
      return
    }
    this.openProject(context, { id, kind: 'actions', title: 'Actions', projectId, threadId })
  }

  /** Opens the thread's note as a sidebar panel, creating one the first time
   *  it's visited so the panel is ready to write into even before a note
   *  exists. The body loads asynchronously onto the tab itself (not local
   *  component state) so an in-progress draft survives the panel being
   *  hidden and shown again. */
  openThreadNote(
    projectId: string,
    threadId: string,
    threadTitle: string,
    options: { edit?: boolean; focusEditor?: boolean } = {}
  ): void {
    const context = this.ensureContext(projectId, threadId)
    const id = `note:${projectId}:${threadId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing) {
      if (existing.kind === 'thread-note') {
        if (options.edit) existing.mode = 'edit'
        if (options.focusEditor) existing.focusRequest += 1
      }
      this.focusInContext(context, id)
      return
    }
    this.open(context, {
      id,
      kind: 'thread-note',
      title: feature('thread-note').name,
      projectId,
      threadId,
      threadTitle,
      savedBody: null,
      draftBody: '',
      mode: 'edit',
      focusRequest: options.focusEditor ? 1 : 0,
      loading: true,
      saving: false,
      error: null
    })
    void this.loadThreadNote(context, id, projectId, threadId)
  }

  private async loadThreadNote(
    context: ThreadSidebarContext,
    tabId: string,
    projectId: string,
    threadId: string
  ): Promise<void> {
    try {
      const note = await invoke('note:get', projectId, threadId)
      const tab = context.tabs.find((candidate) => candidate.id === tabId)
      if (!tab || tab.kind !== 'thread-note') return
      tab.savedBody = note?.body ?? null
      tab.draftBody = note?.body ?? ''
      // Explicit write entry points keep saved notes editable; passive sidebar
      // opens preserve the read-first behavior.
      tab.mode = note && tab.focusRequest === 0 ? 'read' : 'edit'
      tab.loading = false
    } catch (err) {
      const tab = context.tabs.find((candidate) => candidate.id === tabId)
      if (!tab || tab.kind !== 'thread-note') return
      tab.error = err instanceof Error ? err.message : 'Could not load the note'
      tab.loading = false
    }
  }

  /**
   * Ensure a subject's note tab exists and load its body, without focusing it.
   *
   * The global browser view reads a tab's note from its own context, which is
   * never the active workspace context, so it must not steal focus, flip the
   * active project panel or detach the workspace browser the way
   * `openThreadNote` does. The tab is the same one every other note uses.
   */
  ensureThreadNote(projectId: string, threadId: string, threadTitle: string): void {
    const context = this.ensureContext(projectId, threadId)
    const id = `note:${projectId}:${threadId}`
    if (context.tabs.some((tab) => tab.id === id)) return
    context.tabs = [
      ...context.tabs,
      {
        id,
        kind: 'thread-note',
        title: feature('thread-note').name,
        projectId,
        threadId,
        threadTitle,
        savedBody: null,
        draftBody: '',
        mode: 'edit',
        focusRequest: 0,
        loading: true,
        saving: false,
        error: null
      }
    ]
    void this.loadThreadNote(context, id, projectId, threadId)
  }

  openCloudDeployments(projectId: string, threadId: string): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const id = `cloud-deployment:${projectId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing) {
      if (existing.kind === 'cloud-deployment') existing.threadId = threadId
      this.focusInProjectContext(context, id)
      return
    }
    this.openProject(context, {
      id,
      kind: 'cloud-deployment',
      title: 'Cloud Deployments',
      projectId,
      threadId
    })
  }

  /**
   * Dock the display chooser: the tab that is not mirroring anything yet.
   *
   * This is what the rail's own icon and the strip's "+" open. It is reused per
   * project so reaching for the panel twice never leaves two pickers behind, and
   * picking a target turns this tab into the tab that mirrors it.
   */
  openDisplayChooser(projectId: string, threadId: string): string {
    const context = this.ensureProjectContext(projectId, threadId)
    const chooserId = `display:${projectId}:chooser`
    const existing = context.tabs.find((tab) => tab.id === chooserId)
    // A chooser someone already picked from is that target's tab now, and the
    // rail icon must focus it rather than silently retarget a live preview. A
    // second chooser is a new tab, which is exactly what the strip's "+" means.
    if (existing?.kind === 'display' && existing.sourceId === null) {
      existing.threadId = threadId
      this.focusInProjectContext(context, chooserId)
      return chooserId
    }
    const id = existing ? `display:${projectId}:${crypto.randomUUID()}` : chooserId
    this.openProject(context, {
      id,
      kind: 'display',
      title: 'Choose a target',
      projectId,
      threadId,
      sourceKind: null,
      sourceId: null,
      iconUrl: null
    })
    return id
  }

  /**
   * Point one display tab at a target.
   *
   * A target already open in another tab is focused instead of mirrored twice,
   * because two captures of one device are two child processes for one picture.
   * The chooser tab becomes that target's tab in place, so a person who picked
   * from the picker keeps the tab they were standing on, unless that target is
   * already mirrored, in which case the chooser is the tab that goes: leaving it
   * retargeted would put a second mirror of the same device beside the first.
   */
  applyDisplayTarget(
    projectId: string,
    threadId: string,
    tabId: string,
    target: DisplayTarget,
    options: { focus?: boolean } = {}
  ): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const duplicate = context.tabs.find(
      (tab) =>
        tab.kind === 'display' &&
        tab.id !== tabId &&
        tab.sourceId === target.sourceId &&
        tab.sourceKind === target.kind
    )
    if (duplicate) {
      context.tabs = context.tabs.filter((candidate) => candidate.id !== tabId)
      if (options.focus !== false) this.focusInProjectContext(context, duplicate.id)
      return
    }
    const tab = context.tabs.find((candidate) => candidate.id === tabId)
    if (tab?.kind === 'display') {
      tab.title = target.label
      tab.sourceKind = target.kind
      tab.sourceId = target.sourceId
      tab.iconUrl = target.iconUrl ?? tab.iconUrl
      tab.threadId = threadId
      context.tabs = [...context.tabs]
    }
    if (options.focus !== false) this.focusInProjectContext(context, tabId)
  }

  /**
   * Send one display tab back to the chooser.
   *
   * A mirror whose device went away — a simulator shut down after the agent moved
   * to another one, a phone unplugged — has nothing to show and no other control
   * that leads anywhere. Turning the tab back into what it started as is the one
   * honest way forward: the same tab, listing what is mirrorable now, instead of a
   * dead picture the person has to close and reopen.
   */
  rechooseDisplayTarget(
    projectId: string,
    threadId: string,
    tabId: string,
    options: { focus?: boolean } = {}
  ): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const tab = context.tabs.find((candidate) => candidate.id === tabId)
    if (tab?.kind !== 'display') return
    tab.title = 'Choose a target'
    tab.sourceKind = null
    tab.sourceId = null
    tab.iconUrl = null
    tab.threadId = threadId
    context.tabs = [...context.tabs]
    if (options.focus !== false) this.focusInProjectContext(context, tabId)
  }

  /** Mirror one target immediately, in a fresh tab. Used when the picker is not
   *  in front (a target that is already open simply takes focus). */
  openDisplayTarget(
    projectId: string,
    threadId: string,
    target: DisplayTarget,
    options: { focus?: boolean } = {}
  ): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const existing = context.tabs.find(
      (tab) =>
        tab.kind === 'display' && tab.sourceId === target.sourceId && tab.sourceKind === target.kind
    )
    if (existing) {
      if (options.focus !== false) this.focusInProjectContext(context, existing.id)
      return
    }
    const id = `display:${projectId}:${crypto.randomUUID()}`
    const tab: DisplayContextTab = {
      id,
      kind: 'display',
      title: target.label,
      projectId,
      threadId,
      sourceKind: target.kind,
      sourceId: target.sourceId,
      iconUrl: target.iconUrl ?? null
    }
    this.addProjectTab(context, tab, options.focus !== false)
  }

  /**
   * Dock the coordinator for a thread. The title tracks the coordination kind
   * (Assignment vs Achievement vs Audit), so an existing tab is re-titled rather than
   * duplicated when a thread switches modes.
   */
  openCoordinator(projectId: string, threadId: string, title: string): void {
    this.openCoordinatorRow(projectId, threadId, projectId, threadId, title)
  }

  /**
   * Dock a row's coordinator board in the context of the thread on screen.
   *
   * A coordinator board belongs to the row that coordinates, and a reader who
   * steps into a thread that row created (a pawn, a run dispatched into another
   * project) must keep the board: it is the only list those threads appear in, and
   * it is how the reader moves between siblings. So the tab is docked where the
   * reader is and keeps pointing at the row, which is what makes the row's ids,
   * not the on-screen project, the tab's identity.
   */
  openCoordinatorRow(
    anchorProjectId: string,
    anchorThreadId: string,
    rowProjectId: string,
    rowThreadId: string,
    title: string
  ): void {
    const context = this.ensureContext(anchorProjectId, anchorThreadId)
    const id = `coordinator:${rowProjectId}:${rowThreadId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing) {
      existing.title = title
      this.focusInContext(context, id)
      return
    }
    this.open(context, {
      id,
      kind: 'coordinator',
      title,
      projectId: rowProjectId,
      threadId: rowThreadId
    })
  }

  /** Whether the coordinator tab is already docked for a thread. */
  hasCoordinator(projectId: string, threadId: string): boolean {
    const context = this.contextFor(projectId, threadId)
    return context?.tabs.some((tab) => tab.kind === 'coordinator') ?? false
  }

  /** Close the coordinator tab for a thread whose coordination ended, e.g.
   *  the Independent Audit switch was turned off before its first run. The
   *  whole sidebar shell closes with the tab, not just the panel. */
  closeCoordinator(projectId: string, threadId: string): void {
    const context = this.contextFor(projectId, threadId)
    const tab = context?.tabs.find((candidate) => candidate.kind === 'coordinator')
    if (!tab) return
    this.closeContextTab(tab.id)
  }

  /**
   * Dock the assistant knowledge panel for an assistant. There is one panel per
   * assistant, keyed by the assistant id exactly like the file tree keys one panel
   * per file, so opening the knowledge from any task of the assistant focuses the
   * same tab instead of stacking a second copy. An assistant-less task keys on its
   * own thread and so still owns exactly one panel. The tab lives in the
   * project's context, never a task's, so it survives task switches and its
   * section is preserved while the user visits another sidebar tool.
   */
  openAssistantKnowledge(
    projectId: string,
    threadId: string,
    assistantId: string | null,
    title: string
  ): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const id = `assistant-knowledge:${projectId}:${assistantId ?? threadId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing && existing.kind === 'assistant-knowledge') {
      existing.title = title
      existing.threadId = threadId
      existing.assistantId = assistantId
      this.focusInProjectContext(context, id)
      return
    }
    this.openProject(context, {
      id,
      kind: 'assistant-knowledge',
      title,
      projectId,
      threadId,
      assistantId,
      panelTab: 'all'
    })
  }

  openMemory(
    projectId: string,
    threadId: string,
    section?: MemorySection,
    assistantId?: string
  ): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const id = `memory:${projectId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing) {
      if (existing.kind === 'memory') {
        existing.threadId = threadId
        if (section) existing.memorySection = section
        // The assistant follows the selected task, so a task switch inside the
        // assistant space re-targets the already-open panel. A caller that
        // does not know the assistant (a proposal toast, the sources panel) must
        // not wipe the one the panel already resolved for this project.
        if (assistantId !== undefined) existing.assistantId = assistantId
      }
      this.focusInProjectContext(context, id)
      return
    }
    this.openProject(context, {
      id,
      kind: 'memory',
      title: 'Memory',
      projectId,
      threadId,
      memorySection: section ?? 'active',
      assistantId
    })
  }

  openTemporaryChat(
    projectId: string,
    threadId: string,
    mode: TemporaryChatMode,
    selection: string,
    initialContext: string,
    settings: ThreadSettings,
    selectionAttached = true,
    autoPrompt?: string,
    sourceRequestId?: string
  ): TemporaryChatContextTab {
    const context = this.ensureContext(projectId, threadId)

    // Combine repeated "Quick chat" selections into the same tab as long as it
    // has not yet sent its first message, so a user can build up one quick chat
    // with multiple selections and ask across all of them. Once the tab has a
    // message, further selections open a fresh tab.
    if (mode === 'quick' && selectionAttached) {
      const existing = context.tabs.find(
        (tab): tab is TemporaryChatContextTab =>
          tab.kind === 'temporary-chat' &&
          tab.mode === 'quick' &&
          !tab.expired &&
          !agentRuns.isBusy(projectId, tab.temporaryChatId) &&
          threadMessages.messages(projectId, tab.temporaryChatId).length === 0
      )
      if (existing) {
        existing.selections = [...existing.selections, { id: crypto.randomUUID(), text: selection }]
        if (sourceRequestId) existing.sourceRequestId = sourceRequestId
        this.focusInContext(context, existing.id)
        this.touchTemporaryChat(existing)
        return existing
      }
    }

    const temporaryChatId = crypto.randomUUID()
    // The explain auto-prompt commits as a user-sent message immediately, so
    // the moment the tab opens the conversation already shows the selection
    // chip with the action label, never a blank panel while the harness
    // session is still being assembled. The message lives in the shared
    // thread-messages pipeline like every other conversation.
    const seededAutoPrompt = mode === 'elaborate' && selectionAttached ? (autoPrompt ?? '') : ''
    const autoPromptMessageId = seededAutoPrompt ? messageId() : null
    if (autoPromptMessageId !== null) {
      threadMessages.seedMessage(projectId, temporaryChatId, {
        id: autoPromptMessageId,
        role: 'user',
        parts: [
          {
            type: 'text',
            id: `${autoPromptMessageId}:text`,
            messageID: autoPromptMessageId,
            text: mode === 'elaborate' ? 'Explain' : seededAutoPrompt
          }
        ],
        references: [
          {
            id: `${temporaryChatId}.selection.0`,
            label: 'Selection 1',
            text: selection
          }
        ],
        createdAt: Date.now(),
        completedAt: Date.now()
      })
    }
    const tab: TemporaryChatContextTab = {
      id: `temporary-chat:${temporaryChatId}`,
      kind: 'temporary-chat',
      title: mode === 'elaborate' ? 'Explain' : 'Quick chat',
      projectId,
      threadId,
      temporaryChatId,
      sessionId: null,
      mode,
      selections: selectionAttached ? [{ id: crypto.randomUUID(), text: selection }] : [],
      initialContext,
      settings: { ...settings, permissionLevel: 'auto_review' },
      selectionAttached,
      autoPromptSent: false,
      autoPromptMessageId,
      autoPrompt,
      sourceRequestId,
      sessionStarted: false,
      expired: false,
      expiresAt: Date.now() + TEMPORARY_CHAT_INACTIVITY_MS
    }
    this.open(context, tab)
    this.scheduleTemporaryChatExpiry(tab)
    return tab
  }

  /** Reveal the sidebar and focus one of the thread's temporary-chat tabs,
   *  the deep-link target for a side-chat notification. Returns false when
   *  the tab no longer exists (closed or never opened), so the caller can
   *  drop the unread badge instead of leaving it stuck. */
  focusTemporaryChat(projectId: string, threadId: string, temporaryChatId: string): boolean {
    const context = this.contextFor(projectId, threadId)
    const id = `temporary-chat:${temporaryChatId}`
    if (!context?.tabs.some((tab) => tab.id === id)) return false
    this.focusInContext(context, id)
    return true
  }

  touchTemporaryChat(
    tab: TemporaryChatContextTab,
    expiresAt = Date.now() + TEMPORARY_CHAT_INACTIVITY_MS
  ): void {
    if (tab.expired) return
    tab.expiresAt = expiresAt
    this.scheduleTemporaryChatExpiry(tab)
    // Touching the chat is activity inside it, and it is a read signal exactly
    // while that chat is the panel on screen: typing into the chat never goes
    // through a focus event, so the mark a response raised has to drop here.
    //
    // A touch is not a read on its own. The lifecycle keepalive touches the tab
    // when its turn settles, and that happens whether or not the panel is in
    // front: a chat whose controller is still alive behind a closed sidebar, a
    // switched tab, or another thread settles its turn, touches itself, and used
    // to erase the very mark the finished response had just raised. That is why
    // the parent row, the rail icon and the dock badge all stopped lighting up.
    if (this.isTemporaryChatOnScreen(tab.projectId, tab.threadId, tab.temporaryChatId)) {
      temporaryChatUnread.clear(tab.projectId, tab.threadId, tab.temporaryChatId)
    }
  }

  /**
   * Clear the unread mark of the side chat the user is reading right now.
   *
   * Regaining window focus is a read signal for whatever panel is on screen,
   * the same way it settles an open thread's unread flag. A response that landed
   * while the window was in the background is already in front of the user, so
   * the row and rail dots drop now instead of waiting for a click on the rail
   * icon that happens to focus the tab again.
   */
  clearOnScreenTemporaryChatUnread(): void {
    const context = this.activeContext
    if (!context) return
    for (const tab of context.tabs) {
      if (tab.kind !== 'temporary-chat') continue
      if (!this.isTemporaryChatOnScreen(context.projectId, context.threadId, tab.temporaryChatId)) {
        continue
      }
      temporaryChatUnread.clear(context.projectId, context.threadId, tab.temporaryChatId)
    }
  }

  expireTemporaryChat(tab: TemporaryChatContextTab, closeRemote = true): void {
    if (tab.expired) return
    const temporaryChatId = tab.temporaryChatId
    tab.expired = true
    temporaryChatUnread.clear(tab.projectId, tab.threadId, temporaryChatId)
    tab.initialContext = ''
    tab.selectionAttached = false
    tab.autoPromptMessageId = null
    // Conversation state lives in the shared pipeline now, drop its cache so
    // an expired side chat leaves nothing behind.
    threadMessages.clear(tab.projectId, temporaryChatId)
    agentRuns.clear(tab.projectId, temporaryChatId)
    conversationAttention.clear(tab.projectId, temporaryChatId)
    // A message still queued behind the side chat's last turn belongs to the
    // chat that is now gone; a stale key would be swept by the headless
    // dispatcher as if it were a thread.
    rendererRecovery.clearAllQueuedMessages(tab.projectId, temporaryChatId)
    this.clearTemporaryChatExpiry(temporaryChatId)
    if (closeRemote) void invoke('agent:closeTemporaryChat', temporaryChatId)
  }

  restartTemporaryChat(tab: TemporaryChatContextTab): void {
    // A fresh conversation identity: drop the old cache, then regenerate the id.
    threadMessages.clear(tab.projectId, tab.temporaryChatId)
    agentRuns.clear(tab.projectId, tab.temporaryChatId)
    conversationAttention.clear(tab.projectId, tab.temporaryChatId)
    rendererRecovery.clearAllQueuedMessages(tab.projectId, tab.temporaryChatId)
    temporaryChatUnread.clear(tab.projectId, tab.threadId, tab.temporaryChatId)
    this.clearTemporaryChatExpiry(tab.temporaryChatId)
    tab.temporaryChatId = crypto.randomUUID()
    tab.sessionId = null
    // Re-attach the selections on restart only when there are any, a quick chat
    // opened from the last agent turn has no selection attached.
    tab.selectionAttached = tab.selections.length > 0
    tab.autoPromptSent = false
    tab.autoPromptMessageId = null
    tab.sessionStarted = false
    tab.expired = false
    tab.expiresAt = Date.now() + TEMPORARY_CHAT_INACTIVITY_MS
    this.scheduleTemporaryChatExpiry(tab)
  }

  openPrimaryTerminal(projectId: string, threadId: string): void {
    const context = this.ensureProjectContext(projectId, threadId)
    const existing = context.tabs.find(
      (tab) => tab.kind === 'terminal' && tab.projectId === projectId
    )
    if (existing?.kind === 'terminal') {
      existing.threadId = threadId
      this.focusInProjectContext(context, existing.id)
      return
    }
    this.openNewTerminal(projectId, threadId)
  }

  openNewTerminal(projectId: string, threadId: string, startingDirectory?: string): string {
    const context = this.ensureProjectContext(projectId, threadId)
    context.terminalSequence += 1
    const sequence = context.terminalSequence
    // A conversation container hosts several independent conversations, each with
    // its own context, so two of them would otherwise number their first shell
    // alike and the second would take over the first one's pty. The conversation
    // keeps every shell's identity unique.
    const scope = usesThreadWorkspaceMount(projectId) ? threadId : projectId
    const id = `terminal:${scope}:${sequence}`
    const tab: TerminalContextTab = {
      id,
      kind: 'terminal',
      title: sequence === 1 ? 'Terminal' : `Terminal ${sequence}`,
      terminalId: `workbench-${scope}-${sequence}`,
      projectId,
      threadId
    }
    if (startingDirectory !== undefined) tab.startingDirectory = startingDirectory
    this.openProject(context, tab)
    return id
  }

  /** Open a fresh terminal whose shell starts in `directory` (project-relative,
   *  '' for the scope root). Always a new tab so the user can keep their other
   *  shells untouched. */
  openTerminalAt(projectId: string, threadId: string, directory: string): string {
    return this.openNewTerminal(projectId, threadId, directory)
  }

  openDebugger(projectId: string, threadId: string): void {
    if (!import.meta.env.DEV) return
    const context = this.ensureContext(projectId, threadId)
    const id = `debugger:${projectId}:${threadId}`
    const existing = context.tabs.find((tab) => tab.id === id)
    if (existing) {
      this.focusInContext(context, id)
      return
    }
    this.open(context, {
      id,
      kind: 'debugger',
      title: 'Debugger',
      projectId,
      threadId
    })
  }

  openSubagent(
    projectId: string,
    threadId: string,
    partId: string,
    activity: AgentSubagentActivity
  ): void {
    if (activity.pawn === true) return
    const context = this.ensureContext(projectId, threadId)
    const id = `subagent:${projectId}:${threadId}:${activity.childSessionId ?? partId}`
    const existingIndex = context.tabs.findIndex(
      (tab) =>
        tab.kind === 'subagent' &&
        tab.projectId === projectId &&
        tab.threadId === threadId &&
        (tab.sourcePartId === partId ||
          (activity.childSessionId && tab.activity.childSessionId === activity.childSessionId))
    )
    const next: SubagentContextTab = {
      id,
      kind: 'subagent',
      title: subagentTaskLabel(activity),
      projectId,
      threadId,
      sourcePartId: partId,
      activity
    }

    if (existingIndex >= 0) {
      const previousId = context.tabs[existingIndex].id
      context.tabs[existingIndex] = next
      context.tabs = [...context.tabs]
      if (context.activeTabIds.subagent === previousId) context.activeTabIds.subagent = id
      this.focusInContext(context, id)
      return
    }
    this.open(context, next)
  }

  updateSubagent(
    projectId: string,
    threadId: string,
    partId: string,
    activity: AgentSubagentActivity
  ): void {
    if (activity.pawn === true) return
    const context = this.contextFor(projectId, threadId)
    if (!context) return
    const index = context.tabs.findIndex(
      (tab) =>
        tab.kind === 'subagent' &&
        tab.projectId === projectId &&
        tab.threadId === threadId &&
        (tab.sourcePartId === partId ||
          (activity.childSessionId && tab.activity.childSessionId === activity.childSessionId))
    )
    if (index < 0) return
    const current = context.tabs[index]
    if (current.kind !== 'subagent') return
    const nextId = `subagent:${projectId}:${threadId}:${activity.childSessionId ?? partId}`
    const nextTitle = subagentTaskLabel(activity)
    if (
      current.id === nextId &&
      current.title === nextTitle &&
      sameSubagentActivity(current.activity, activity)
    ) {
      return
    }
    context.tabs[index] = {
      ...current,
      id: nextId,
      title: nextTitle,
      activity
    }
    if (context.activeTabIds.subagent === current.id) {
      context.activeTabIds.subagent = context.tabs[index].id
    }
    context.tabs = [...context.tabs]
  }

  /**
   * Keep the live work of an app-owned draft run on its own tab.
   *
   * The offshoot session has no provider-native transcript to load, so the trace
   * the parent already receives is what the panel shows. Nothing accumulates for
   * a tab nobody opened: the caller only updates tabs that exist.
   */
  updateSubagentDraftTrace(
    projectId: string,
    threadId: string,
    partId: string,
    trace: AgentPart[]
  ): void {
    const context = this.contextFor(projectId, threadId)
    if (!context) return
    const index = context.tabs.findIndex(
      (tab) =>
        tab.kind === 'subagent' &&
        tab.projectId === projectId &&
        tab.threadId === threadId &&
        tab.sourcePartId === partId
    )
    if (index < 0) return
    const current = context.tabs[index]
    if (current.kind !== 'subagent') return
    context.tabs[index] = { ...current, draftTrace: trace }
    context.tabs = [...context.tabs]
  }

  /**
   * Count a panel tab as visited, so the switcher can list it in recency order.
   *
   * Only the panels that keep their own tab strip count (terminal, files, thread
   * browser). A `files` tab still showing the empty "Open file" browser is not a
   * file the user opened, so it is left out.
   */
  private recordPanelVisit(tab: ContextSidebarTab): void {
    if (tab.kind === 'terminal' || tab.kind === 'browser') {
      recentVisits.recordPanelTab(tab.id)
    } else if (tab.kind === 'files' && tab.fileTabId !== null) {
      recentVisits.recordPanelTab(tab.id)
    }
  }

  private focusInContext(context: ThreadSidebarContext, id: string): void {
    const tab = context.tabs.find((candidate) => candidate.id === id)
    if (!tab) return
    this.recordPanelVisit(tab)
    this.host.hideBrowserForFocus()
    context.activeTabIds[tab.kind] = id
    const project = this.ensureProjectContext(context.projectId, context.threadId)
    project.activeKind = tab.kind
    // A panel focused on a thread that is not the one on screen is remembered
    // where it belongs, but it must not surface the region: the tab lives in that
    // thread's own context, so making the project region visible opened the
    // sidebar with no active tab in it, out of nowhere, on an unrelated thread.
    // Only the on-screen thread's own panel opens the region, and only it may
    // clear what the user is looking at there.
    if (!this.isOnScreenContext(context)) return
    project.visible = true
    this.host.clearNotifications()
    // Focusing a side chat is the act of reading its response, drop the
    // parent thread's unread-side-chat badge the moment the panel surfaces.
    if (tab.kind === 'temporary-chat') {
      temporaryChatUnread.clear(context.projectId, context.threadId, tab.temporaryChatId)
    }
  }

  /** Whether a thread context is the one the sidebar is docked on right now. */
  private isOnScreenContext(context: ThreadSidebarContext): boolean {
    return (
      context.projectId === this.host.activeProjectId() &&
      context.threadId === this.host.activeThreadId()
    )
  }

  /**
   * Whether one side chat is the panel the user is reading right now: its tab is
   * the focused tab on the on-screen thread and the sidebar is showing that
   * panel.
   *
   * A response that lands while this is false is unread until the tab is
   * focused, which is the rule the context rail's unread mark reads. Focusing
   * the tab is what clears it (see `focusInContext`), so the mark can never
   * outlive the read the user actually did.
   */
  isTemporaryChatOnScreen(projectId: string, threadId: string, temporaryChatId: string): boolean {
    const context = this.contexts[contextKey(projectId, threadId)]
    const project = this.projectContexts[projectId]
    if (!context || !project?.visible) return false
    if (project.activeKind !== 'temporary-chat') return false
    if (!this.isOnScreenContext(context)) return false
    return context.activeTabIds['temporary-chat'] === `temporary-chat:${temporaryChatId}`
  }

  private open(context: ThreadSidebarContext, tab: ContextSidebarTab): void {
    const index = context.tabs.findIndex((existing) => existing.id === tab.id)
    if (index >= 0) {
      context.tabs[index] = tab
      context.tabs = [...context.tabs]
    } else {
      context.tabs = [...context.tabs, tab]
    }
    this.focusInContext(context, tab.id)
  }

  /**
   * Every display tab mirroring something, in whichever project's dock it sits.
   *
   * A display tab belongs to the project that owns the mirror, not to the project
   * on screen, so the workspace reads every dock instead of only the active one.
   * Reading only the active docks made a project switch look like the mirror had
   * ended, and the report went to `null` while the tab was still mirroring the
   * device in the other project.
   */
  mirroredDisplayTabs(): MirroredDisplay[] {
    const mirrored: MirroredDisplay[] = []
    for (const context of Object.values(this.projectContexts)) {
      for (const tab of context.tabs) {
        if (tab.kind !== 'display' || tab.sourceKind === null || tab.sourceId === null) continue
        mirrored.push({
          tabId: tab.id,
          kind: tab.sourceKind,
          sourceId: tab.sourceId,
          threadId: tab.threadId,
          projectId: tab.projectId
        })
      }
    }
    return mirrored
  }

  /** The project that already has a tab mirroring this target, when one does.
   *  A second agent attaching to the same device wears its own row's mark, but it
   *  does not earn a second capture of a device that is already on display. */
  displayTabProjectFor(kind: DisplaySourceKind, sourceId: string): string | null {
    for (const context of Object.values(this.projectContexts)) {
      for (const tab of context.tabs) {
        if (tab.kind === 'display' && tab.sourceKind === kind && tab.sourceId === sourceId) {
          return tab.projectId
        }
      }
    }
    return null
  }

  private focusInProjectContext(context: ProjectSidebarContext, id: string): void {
    const tab = context.tabs.find((candidate) => candidate.id === id)
    if (!tab) return
    this.recordPanelVisit(tab)
    this.host.hideBrowserForFocus()
    context.activeTabIds[tab.kind] = id
    this.host.clearNotifications()
    if (tab.kind === 'terminal' && this.host.terminalPlacement() === 'bottom') {
      context.terminalActiveTabId = id
      context.terminalDockOpen = true
    } else {
      context.activeKind = tab.kind
      context.visible = true
    }
  }

  private openProject(context: ProjectSidebarContext, tab: ContextSidebarTab): void {
    this.addProjectTab(context, tab, true)
  }

  /**
   * Put a tab in a project's dock, focusing it only when asked.
   *
   * A mirror an agent asked for belongs to that agent's thread, which may well be
   * in another project than the one on screen. The tab belongs in that project's
   * dock, but focusing it would yank the surface the person is reading, so a tab
   * that is not theirs is docked silently and waits there.
   */
  private addProjectTab(
    context: ProjectSidebarContext,
    tab: ContextSidebarTab,
    focus: boolean
  ): void {
    const index = context.tabs.findIndex((existing) => existing.id === tab.id)
    if (index >= 0) {
      context.tabs[index] = tab
      context.tabs = [...context.tabs]
    } else {
      context.tabs = [...context.tabs, tab]
    }
    if (focus) this.focusInProjectContext(context, tab.id)
  }

  private scheduleTemporaryChatExpiry(tab: TemporaryChatContextTab): void {
    this.clearTemporaryChatExpiry(tab.temporaryChatId)
    if (tab.expired) return
    const temporaryChatId = tab.temporaryChatId
    const timer = setTimeout(
      () => {
        if (tab.temporaryChatId === temporaryChatId) {
          this.expireTemporaryChat(tab)
        }
      },
      Math.max(0, tab.expiresAt - Date.now())
    )
    this.temporaryChatExpiryTimers.set(temporaryChatId, timer)
  }

  private clearTemporaryChatExpiry(temporaryChatId: string): void {
    const timer = this.temporaryChatExpiryTimers.get(temporaryChatId)
    if (timer) clearTimeout(timer)
    this.temporaryChatExpiryTimers.delete(temporaryChatId)
  }
}
