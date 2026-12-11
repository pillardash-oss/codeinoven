import { invoke } from '$lib/ipc.svelte'
import { coordinatorDockState } from './coordinator-dock.svelte'
import { SidebarBrowserTabs } from './context-sidebar-browser.svelte'
import type { BrowserTabRuntime } from './browser-tab-status'
import type { BrowserPageState, BrowserThreadBrowserPage } from '$shared/ipc-contract'
import { loadTerminalPlacement, saveTerminalPlacement } from './context-sidebar-persistence'
import { SidebarTabContexts } from './context-sidebar-tabs.svelte'
import {
  EMPTY_TABS,
  isProjectTab,
  ATTENTION_TAB_ID,
  attentionTab,
  NOTIFICATIONS_TAB,
  STICKY_NOTES_TAB,
  TEMPORARY_CHAT_INACTIVITY_MS,
  type ContextSidebarTab,
  type BrowserContextTab,
  type MemorySection,
  type TemporaryChatContextTab,
  type TemporaryChatMode,
  type TerminalContextTab,
  type TerminalPlacement,
  type ThreadNoteContextTab
} from './context-sidebar-types'
import {
  conversationScopeId,
  type AgentPart,
  type AgentSubagentActivity,
  type ThreadSettings
} from '$shared/types'
import type { DisplaySourceKind } from '$shared/ipc/display'
import type { DisplayTarget, MirroredDisplay } from './context-sidebar-tabs.svelte'
import { notificationPanelState } from './notification-panel.svelte'

export type {
  ActionsContextTab,
  AttentionContextTab,
  BrowserAgentContextTab,
  BrowserBookmarksContextTab,
  BrowserBoxesContextTab,
  BrowserContextTab,
  BrowserDownloadsContextTab,
  BrowserExtensionsContextTab,
  BrowserHistoryContextTab,
  BrowserPopupWindowContextTab,
  CloudDeploymentContextTab,
  ContextSidebarTab,
  CoordinatorContextTab,
  DebuggerContextTab,
  DiffContextTab,
  DisplayContextTab,
  FilesContextTab,
  GitContextTab,
  MemoryContextTab,
  MemorySection,
  NotificationContextTab,
  StickyNotesContextTab,
  SourcesContextTab,
  SubagentContextTab,
  TemporaryChatContextTab,
  TemporaryChatMode,
  TerminalContextTab,
  TerminalPlacement,
  ThreadNoteContextTab
} from './context-sidebar-types'
export { EXPLAIN_SELECTION_PROMPT, STICKY_NOTES_TAB } from './context-sidebar-types'

const CONTEXT_SIDEBAR_MIN_WIDTH = 340
const CONTEXT_SIDEBAR_MAX_WIDTH = 1600
/**
 * How long a closed notification panel keeps the tab and family it was last on.
 * Reopening inside this window shows the same section again, because the user
 * stepped away from the panel rather than away from what it was showing; past it
 * the panel opens on All, the single list every kind and family shares.
 */
const NOTIFICATION_PANEL_TAB_GRACE_MS = 5 * 60 * 1000
/**
 * The room the rail always leaves for the surface beside it.
 *
 * The rail shares its row with the conversation (and, in the global browser,
 * with the page). Its width is a user preference stored in pixels, so without
 * this floor the drag had no viewport-aware ceiling and the surface beside it
 * could be squeezed down to nothing. 360 is the same floor the workspace grid
 * already keeps for a conversation (`minmax(360px, 1fr)`), so the rail, the grid
 * and the browser view all agree on how much is untouchable.
 */
export const CONTEXT_SIDEBAR_MAIN_MIN_WIDTH = 360
const TERMINAL_DOCK_MIN_HEIGHT = 180
const TERMINAL_DOCK_MAX_HEIGHT = 560

/**
 * The widest the rail may be inside a viewport of `viewportWidth`.
 *
 * `CONTEXT_SIDEBAR_MAX_WIDTH` alone is not enough: a 1600px rail is legal in a
 * wide window and fatal in a narrow one, where it would push the conversation or
 * the page out of existence. The ceiling therefore drops with the window and
 * never falls below the rail's own minimum.
 */
export function contextSidebarMaxWidth(viewportWidth: number): number {
  return Math.max(
    CONTEXT_SIDEBAR_MIN_WIDTH,
    Math.min(CONTEXT_SIDEBAR_MAX_WIDTH, Math.round(viewportWidth) - CONTEXT_SIDEBAR_MAIN_MIN_WIDTH)
  )
}

/** The window width to clamp against, or the widest window that needs no clamp.
 *  Module-scope safety only: the rail is a renderer surface. */
function currentViewportWidth(): number {
  return typeof window === 'undefined'
    ? CONTEXT_SIDEBAR_MAX_WIDTH + CONTEXT_SIDEBAR_MAIN_MIN_WIDTH
    : window.innerWidth
}

class ContextSidebarState {
  private activeProjectId: string | null = $state(null)
  /** The thread the user actually opened, used for restore and identity reads. */
  private activeThreadId: string | null = $state(null)
  /** The sidebar row that stands for the open thread: a worker/auditor child
   *  delegates to its coordinator, so the child opens the parent's tab context
   *  instead of an empty one. See `activeThreadRowId`. */
  private activeRowThreadId: string | null = $state(null)
  private notificationsVisibleState = $state(false)
  /**
   * When the notification panel was last closed, so reopening it can tell a user
   * who stepped away for a moment from one coming back to it much later.
   * `0` means this session never closed it, which opens on All.
   */
  private notificationsHiddenAt = 0

  /**
   * Whether the notifications panel owns the shared sidebar region. Every close
   * path (the toggle, `hide`, another rail surface taking the region, a tab
   * close) writes through this setter, which is what records the moment it went
   * away without each of those paths having to remember to.
   */
  get notificationsVisible(): boolean {
    return this.notificationsVisibleState
  }

  private set notificationsVisible(visible: boolean) {
    if (visible === this.notificationsVisibleState) return
    this.notificationsVisibleState = visible
    if (!visible) this.notificationsHiddenAt = Date.now()
  }
  /** Global sticky notes share the right sidebar region with notifications. */
  private stickyNotesVisible = $state(false)
  /** The auto-resolved decision panel, held with the conversation it belongs to.
   *  Mutually exclusive with notifications: only one owns the sidebar at a time. */
  private attentionScope = $state<{ projectId: string; threadId: string } | null>(null)
  /**
   * How the sidebar resolves a thread's browser scope. The sidebar holds no
   * thread rows, and the workspace owns the only list of them, so the workspace
   * registers this one resolver: it maps a thread to the conversation that owns
   * its browser tabs (see `conversationScopeId`), which is what makes a
   * assistant's threads keep one browser across a thread switch. Until it is
   * registered, a conversation is scoped by its own thread, which is the
   * pre-assistant behaviour.
   */
  private threadBrowserScopeResolver: ((projectId: string, threadId: string) => string) | null =
    null
  /**
   * How the sidebar names a conversation scope's own box. The workspace owns the
   * only list of projects, assistants and threads, so it registers this one
   * resolver; until then a scope's box is named generically.
   */
  private threadBrowserScopeLabelResolver = $state<
    ((projectId: string, threadId: string) => string) | null
  >(null)
  width = $state(480)
  terminalHeight = $state(320)
  terminalPlacement = $state<TerminalPlacement>(loadTerminalPlacement())
  /** Monotonic trigger: each `requestCloseActiveTab()` call bumps this so a
   *  consumer (Workspace) can run the close-through-confirmation flow. */
  closeActiveTabRequest = $state(0)
  /** The tab a pending close-shortcut request targets. Captured when the
   *  request is made, because closing a tab changes which tab is active: a
   *  consumer that resolved the tab itself would close the next one too, and
   *  then every panel the user opened afterwards. */
  private closeShortcutTabId: string | null = null
  /** Requests already served, so one request closes exactly one tab. */
  private consumedCloseActiveTabRequestCount = 0

  private tabContexts = new SidebarTabContexts({
    activeProjectId: () => this.activeProjectId,
    activeThreadId: () => this.activeRowThreadId ?? this.activeThreadId,
    // The same conversation identity the browser tabs group by: a hidden
    // conversation container's sidebar tabs follow the conversation on screen,
    // so one assistant's own files never stand in the next one's panel.
    threadScopeId: (projectId, threadId) => this.threadBrowserScopeId(projectId, threadId),
    terminalPlacement: () => this.terminalPlacement,
    hideBrowserForFocus: () => this.browser.hideForFocus(),
    clearNotifications: () => {
      this.notificationsVisible = false
      this.stickyNotesVisible = false
      this.attentionScope = null
    }
  })

  private browser = new SidebarBrowserTabs({
    activeProjectId: () => this.activeProjectId,
    activeThreadId: () => this.activeThreadId,
    threadScopeId: (projectId, threadId) => this.threadBrowserScopeId(projectId, threadId),
    clearNotifications: () => {
      this.notificationsVisible = false
      this.stickyNotesVisible = false
      this.attentionScope = null
    }
  })

  /** Wire the sidebar's browser tabs.
   *
   * The sidebar's browser is not part of the first paint, so its stored tab list
   * and its page-state listener are held back until the runtime seam asks for
   * them (see `startBrowserRuntime`). Idempotent. */
  startBrowserTabs(): void {
    this.browser.start()
  }

  /** Register the workspace's thread-to-conversation resolver (see
   *  `threadBrowserScopeResolver`). */
  setThreadBrowserScopeResolver(resolver: (projectId: string, threadId: string) => string): void {
    this.threadBrowserScopeResolver = resolver
  }

  private threadBrowserScopeId(projectId: string, threadId: string): string {
    return (
      this.threadBrowserScopeResolver?.(projectId, threadId) ??
      conversationScopeId(projectId, threadId, null)
    )
  }

  /** Register the workspace's scope-to-name resolver (see
   *  `threadBrowserScopeLabelResolver`). */
  setThreadBrowserScopeLabelResolver(
    resolver: (projectId: string, threadId: string) => string
  ): void {
    this.threadBrowserScopeLabelResolver = resolver
  }

  private threadBrowserScopeLabel(projectId: string, threadId: string): string {
    return this.threadBrowserScopeLabelResolver?.(projectId, threadId) ?? 'This conversation'
  }

  /** Every owned browser tab, including projects and threads currently offscreen. */
  get browserTabs(): readonly BrowserContextTab[] {
    return this.browser.tabs
  }

  get tabs(): ContextSidebarTab[] {
    return [
      ...(this.tabContexts.activeProjectContext?.tabs ?? EMPTY_TABS),
      ...(this.tabContexts.activeContext?.tabs.filter((tab) => !isProjectTab(tab)) ?? EMPTY_TABS),
      ...this.browser.activeTabs,
      ...(this.notificationsVisible ? [NOTIFICATIONS_TAB] : []),
      ...(this.stickyNotesVisible ? [STICKY_NOTES_TAB] : []),
      ...(this.attentionScope
        ? [attentionTab(this.attentionScope.projectId, this.attentionScope.threadId)]
        : [])
    ]
  }

  /** Resolve a live temporary-chat tab without passing its mutable proxy
   *  through a component prop. The sidebar store remains the sole owner. */
  temporaryChatTab(tabId: string): TemporaryChatContextTab | null {
    return this.tabContexts.temporaryChatTab(tabId)
  }

  /** Live temporary (side) chats hanging off one thread, so a thread row can
   *  mark that a side chat exists without owning the tab contexts. */
  temporaryChatsFor(projectId: string, threadId: string): TemporaryChatContextTab[] {
    return this.tabContexts.temporaryChatsFor(projectId, threadId)
  }

  /**
   * Whether a side chat is the panel the user is reading right now.
   *
   * A side chat's response that lands while this is false is unread until its
   * tab is focused, which is what the rail's unread mark and the thread row's
   * side-chat badge both report.
   */
  isTemporaryChatOnScreen(projectId: string, threadId: string, temporaryChatId: string): boolean {
    return this.tabContexts.isTemporaryChatOnScreen(projectId, threadId, temporaryChatId)
  }

  get activeTabId(): string | null {
    return this.sidebarActiveTabId
  }

  get visible(): boolean {
    return this.sidebarVisible
  }

  get activeTab(): ContextSidebarTab | null {
    return this.sidebarActiveTab
  }

  get rememberedBrowserTabId(): string | null {
    return this.browser.rememberedTabId
  }

  /**
   * The browser tab the sidebar's browser region is on for the conversation on
   * screen, or null when it holds none.
   *
   * The full screen browser shows this tab: it is the single source of truth
   * the overlay mirrors, so a tab a link opened, a reopened tab or a close that
   * fell back all land the overlay on the tab the user is actually reading.
   */
  get activeBrowserTabId(): string | null {
    return this.browser.activeTabIdOrLast()
  }

  /**
   * The page the conversation on screen has in its thread browser, in the shape
   * main needs to reach it.
   *
   * The workspace reports this to main so an agent's browser capability can read
   * the page the user is on rather than only a page it opened itself (see
   * `SidebarBrowserTabs.activePage`).
   */
  get activeBrowserPage(): BrowserThreadBrowserPage | null {
    return this.browser.activePage
  }

  /**
   * Tabs shown in the right sidebar. When the terminal is docked at the
   * bottom, terminal tabs live in the dock and are excluded here; otherwise
   * every tab (including terminals) renders in the sidebar.
   */
  get sidebarTabs(): ContextSidebarTab[] {
    const tabs = [
      ...(this.tabContexts.activeProjectContext?.tabs ?? EMPTY_TABS),
      ...(this.tabContexts.activeContext?.tabs.filter((tab) => !isProjectTab(tab)) ?? EMPTY_TABS),
      ...this.browser.activeTabs
    ]
    const positionedTabs =
      this.terminalPlacement === 'bottom' ? tabs.filter((tab) => tab.kind !== 'terminal') : tabs
    const withNotifications = this.notificationsVisible
      ? [...positionedTabs, NOTIFICATIONS_TAB]
      : positionedTabs
    const withStickyNotes = this.stickyNotesVisible
      ? [...withNotifications, STICKY_NOTES_TAB]
      : withNotifications
    return this.attentionScope
      ? [
          ...withStickyNotes,
          attentionTab(this.attentionScope.projectId, this.attentionScope.threadId)
        ]
      : withStickyNotes
  }

  /** Tabs shown in the bottom terminal dock. Empty while docked to the right. */
  get terminalTabs(): TerminalContextTab[] {
    if (this.terminalPlacement !== 'bottom') return EMPTY_TABS as TerminalContextTab[]
    return (this.tabContexts.activeProjectContext?.tabs ?? EMPTY_TABS).filter(
      (tab): tab is TerminalContextTab => tab.kind === 'terminal'
    )
  }

  /**
   * Whether the right sidebar should render at all. Independent of the bottom
   * terminal dock: when the sidebar has no non-terminal tabs it still renders
   * its empty/actions state so the user can add files, git, sources, etc.
   */
  get sidebarVisible(): boolean {
    if (this.notificationsVisible) return true
    if (this.stickyNotesVisible) return true
    if (this.attentionScope) return true
    if (this.browser.visible && this.browser.activeTabs.length > 0) return true
    return this.activeThreadId !== null && (this.tabContexts.activeProjectContext?.visible ?? false)
  }

  /**
   * Whether the bottom terminal dock should render at all. Fully independent
   * of the right sidebar, hiding the sidebar never hides the dock.
   */
  get terminalDockVisible(): boolean {
    return (
      this.terminalPlacement === 'bottom' &&
      this.activeThreadId !== null &&
      this.tabContexts.activeProjectContext?.terminalDockOpen !== false &&
      this.terminalTabs.length > 0
    )
  }

  /**
   * Whether the bottom terminal dock is folded into its thin restore bar.
   * True while the dock is closed but terminal tabs still exist, so a user can
   * expand the shell back to its previous height from the chevron bar.
   */
  get terminalDockCollapsed(): boolean {
    return (
      this.terminalPlacement === 'bottom' &&
      this.activeThreadId !== null &&
      this.tabContexts.activeProjectContext?.terminalDockOpen === false &&
      this.terminalTabs.length > 0
    )
  }

  /** Toggle the bottom terminal dock without touching the sidebar. */
  toggleTerminalDock(): void {
    const context = this.tabContexts.activeProjectContext
    if (!context || this.terminalPlacement !== 'bottom') return
    context.terminalDockOpen = !context.terminalDockOpen
  }

  /** Move terminals between the sidebar and the bottom dock. */
  setTerminalPlacement(placement: TerminalPlacement): void {
    this.terminalPlacement = placement
    saveTerminalPlacement(placement)
    const context = this.tabContexts.activeProjectContext
    if (!context) return
    const terminalTabs = context.tabs.filter(
      (tab): tab is TerminalContextTab => tab.kind === 'terminal'
    )
    const rememberedTerminalId = context.terminalActiveTabId ?? context.activeTabIds.terminal
    const activeTerminalId =
      rememberedTerminalId && terminalTabs.some((tab) => tab.id === rememberedTerminalId)
        ? rememberedTerminalId
        : (terminalTabs.at(-1)?.id ?? null)

    this.notificationsVisible = false
    this.stickyNotesVisible = false
    if (placement === 'bottom') {
      context.terminalDockOpen = true
      context.terminalActiveTabId = activeTerminalId
      // Moving the terminal out of the sidebar also closes that region. The
      // bottom dock is the only panel the placement action should reveal.
      context.visible = false
    } else {
      // Terminals rejoin the sidebar as the active tool, rather than revealing
      // whichever non-terminal panel happened to be active before docking.
      if (activeTerminalId) {
        context.activeKind = 'terminal'
        context.activeTabIds.terminal = activeTerminalId
        context.visible = true
      }
    }
  }

  /** Active tab id for the right sidebar (ignores terminal tabs). */
  get sidebarActiveTabId(): string | null {
    if (this.notificationsVisible) return NOTIFICATIONS_TAB.id
    if (this.stickyNotesVisible) return STICKY_NOTES_TAB.id
    if (this.attentionScope) return ATTENTION_TAB_ID
    if (this.browser.visible) {
      return this.browser.activeTabIdOrLast()
    }
    const project = this.tabContexts.activeProjectContext
    const kind = project?.activeKind
    if (!project || !kind) return null
    const tabs = this.sidebarTabs.filter((tab) => tab.kind === kind)
    const activeId = this.tabContexts.activeTabIdForKind(kind)?.[kind]
    return activeId && tabs.some((tab) => tab.id === activeId)
      ? activeId
      : (tabs.at(-1)?.id ?? null)
  }

  /** Active tab id for the bottom terminal dock. */
  get terminalActiveTabId(): string | null {
    if (this.terminalPlacement !== 'bottom') return null
    const context = this.tabContexts.activeProjectContext
    if (!context) return null
    if (
      context.terminalActiveTabId &&
      this.terminalTabs.some((tab) => tab.id === context.terminalActiveTabId)
    ) {
      return context.terminalActiveTabId
    }
    return this.terminalTabs.at(-1)?.id ?? null
  }

  /** The tab the sidebar content should render for. */
  get sidebarActiveTab(): ContextSidebarTab | null {
    if (this.notificationsVisible) return NOTIFICATIONS_TAB
    if (this.stickyNotesVisible) return STICKY_NOTES_TAB
    if (this.attentionScope) {
      return attentionTab(this.attentionScope.projectId, this.attentionScope.threadId)
    }
    return this.sidebarTabs.find((tab) => tab.id === this.sidebarActiveTabId) ?? null
  }

  /** The terminal the dock content should render for. */
  get terminalActiveTab(): TerminalContextTab | null {
    return this.terminalTabs.find((tab) => tab.id === this.terminalActiveTabId) ?? null
  }

  threadIdForProject(projectId: string): string | null {
    return this.activeProjectId === projectId ? this.activeThreadId : null
  }

  /** The project the sidebar's context is docked on. A caller that shows a
   *  thread reads this to tell whether the sidebar already follows it. */
  get dockedProjectId(): string | null {
    return this.activeProjectId
  }

  /**
   * Keep the sidebar docked on the thread the workspace is showing.
   *
   * Every ordinary thread open goes through `activateThread`, so this is a
   * repair rather than the normal path. It exists because a surface that changes
   * the visible thread without going through that call leaves the sidebar on the
   * project it was docked on before, and the sidebar's panels are scoped to the
   * project it is docked on: another project's coordinator board then stays on
   * screen until the user toggles something. Acting only on a mismatch means a
   * sidebar that is already correct is never re-activated.
   */
  ensureDockedThread(
    projectId: string,
    threadId: string,
    threadTitle?: string,
    rowThreadId?: string
  ): void {
    const row = rowThreadId ?? threadId
    if (
      this.activeProjectId === projectId &&
      this.activeThreadId === threadId &&
      this.activeRowThreadId === row
    ) {
      return
    }
    this.activateThread(projectId, threadId, threadTitle, rowThreadId)
  }

  /** `rowThreadId` is the sidebar row that represents `threadId`. A worker or
   *  auditor child passes its coordinator so the child opens the parent's tab
   *  context, which is where the coordinator panel is docked. It defaults to
   *  `threadId` for every normal thread. */
  activateThread(
    projectId: string,
    threadId: string,
    threadTitle?: string,
    rowThreadId?: string
  ): void {
    const keepNotificationsVisible = this.notificationsVisible
    const keepStickyNotesVisible = this.stickyNotesVisible
    // The decision panel is keyed to one conversation, so it survives a switch
    // only while that same conversation stays open.
    const keepAttentionVisible =
      this.attentionScope !== null &&
      this.attentionScope.projectId === projectId &&
      this.attentionScope.threadId === threadId
    const projectChanged = this.activeProjectId !== projectId
    const previousTab = this.sidebarActiveTab
    // Only the entering thread's own board is restored. A board never follows the
    // user onto a thread that is not in the session, so coming from a design
    // thread opens the new thread's own panel (or nothing) instead of the board
    // the user just left.
    const inheritedWork =
      !projectChanged && previousTab?.kind === 'coordinator'
        ? coordinatorDockState.inheritWork(projectId, rowThreadId ?? threadId)
        : null
    // Capture before `activeProjectId` moves: the native view (if any) belongs
    // to the outgoing project and must be detached from the store layer so the
    // floating view never outlives its sidebar visibility.
    const browserWasVisible = this.browser.visible
    const previousBrowserTabId =
      this.browser.activeTabId ?? this.browser.activeTabs.at(-1)?.id ?? null
    this.activeProjectId = projectId
    this.activeThreadId = threadId
    this.activeRowThreadId = rowThreadId ?? threadId
    const contextThreadId = this.activeRowThreadId
    this.tabContexts.ensureProjectContext(projectId, contextThreadId)
    this.tabContexts.ensureContext(projectId, contextThreadId)
    this.tabContexts.rebindProjectTabs(projectId, contextThreadId)
    this.tabContexts.ensureActiveThreadPanel(projectId, contextThreadId, threadTitle)
    if (inheritedWork)
      this.tabContexts.openCoordinator(projectId, contextThreadId, inheritedWork.label)
    this.notificationsVisible = keepNotificationsVisible
    this.stickyNotesVisible = keepStickyNotesVisible
    if (!keepAttentionVisible) this.attentionScope = null
    this.browser.visible =
      !keepNotificationsVisible &&
      !keepStickyNotesVisible &&
      !keepAttentionVisible &&
      !projectChanged &&
      this.browser.visible &&
      this.browser.activeTabs.length > 0
    if (browserWasVisible && !this.browser.visible && previousBrowserTabId) {
      void invoke('browser:hide', previousBrowserTabId)
    }
  }

  deactivateThread(): void {
    this.browser.hide()
    this.activeProjectId = null
    this.activeThreadId = null
    this.activeRowThreadId = null
  }

  /**
   * Which region last held the sidebar: a context panel, the browser tabs, or
   * the notifications list. Recorded as the region leaves the screen, so the
   * toggle shortcut (Cmd/Ctrl+Shift+S) can bring back exactly what the user was
   * looking at instead of guessing from whatever panel is still remembered.
   */
  private lastRegion: 'context' | 'browser' | 'notifications' | 'sticky-notes' | 'attention' =
    'context'

  /**
   * Toggle the sidebar region without picking a panel for it: hide whatever is
   * on screen, otherwise bring back the region the user last selected there.
   *
   * Returns false when no region has ever been selected (a fresh thread that
   * opened nothing yet), so the caller can open a sensible default tool instead
   * of leaving the shortcut dead.
   */
  toggleLastSelected(): boolean {
    if (this.sidebarVisible) {
      this.hide()
      return true
    }
    if (this.lastRegion === 'notifications') {
      // Notifications are hidden right now, so this reveals them again (and
      // detaches the browser view the same way the header button does).
      this.toggleNotifications()
      return true
    }
    if (this.lastRegion === 'sticky-notes') {
      this.showStickyNotes()
      return true
    }
    if (this.lastRegion === 'attention' && this.activeProjectId && this.activeThreadId) {
      // The decision panel is hidden right now, so this reveals it again.
      this.toggleAttention(this.activeProjectId, this.activeThreadId)
      return true
    }
    if (this.lastRegion === 'browser') {
      const tabId = this.browser.rememberedTabId
      if (tabId) {
        this.focus(tabId)
        return true
      }
      // Every browser tab for this project is gone: fall through to the panel.
    }
    const context = this.activeProjectId
      ? this.tabContexts.ensureProjectContext(this.activeProjectId)
      : null
    if (!context || this.sidebarActiveTab === null) return false
    context.visible = true
    return true
  }

  hide(): void {
    if (this.notificationsVisible) {
      this.lastRegion = 'notifications'
      this.notificationsVisible = false
      return
    }
    if (this.stickyNotesVisible) {
      this.lastRegion = 'sticky-notes'
      this.stickyNotesVisible = false
      return
    }
    if (this.attentionScope) {
      this.lastRegion = 'attention'
      this.attentionScope = null
      return
    }
    if (this.browser.visible) {
      this.lastRegion = 'browser'
      this.browser.hideForFocus()
      const context = this.tabContexts.activeProjectContext
      if (context) context.visible = false
      return
    }
    this.lastRegion = 'context'
    const context = this.tabContexts.activeProjectContext
    if (context) context.visible = false
  }

  /** Opened from the dock rail's Files icon. Reveals whatever file panel was
   *  last in focus instead of always jumping to the empty "Open file"
   *  browser tab, hiding the sidebar must not lose the file the user was
   *  looking at. The browser tab only ever appears when no file has been
   *  opened yet. */
  openFiles(projectId: string, threadId: string): void {
    this.tabContexts.openFiles(projectId, threadId)
  }

  openProjectFile(
    projectId: string,
    threadId: string,
    fileTabId: string,
    path: string,
    preview = false
  ): void {
    this.tabContexts.openProjectFile(projectId, threadId, fileTabId, path, preview)
  }

  updateProjectFileMapping(
    projectId: string,
    previousFileTabId: string,
    nextFileTabId: string,
    nextPath: string
  ): void {
    this.tabContexts.updateProjectFileMapping(projectId, previousFileTabId, nextFileTabId, nextPath)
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
    focus: boolean
  ): boolean {
    return this.tabContexts.remapProjectFile(
      projectId,
      previousFileTabId,
      nextFileTabId,
      nextPath,
      preview,
      focus
    )
  }

  /** Stop rendering a file tab as a preview (italicised), used when the user
   *  starts editing it, which pins the tab. */
  pinProjectFile(projectId: string, fileTabId: string): void {
    this.tabContexts.pinProjectFile(projectId, fileTabId)
  }

  closeProjectFile(projectId: string, fileTabIds: ReadonlySet<string>): void {
    this.tabContexts.closeProjectFile(projectId, fileTabIds)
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
    this.tabContexts.openDiff(projectId, threadId, checkpointId, revealPath)
  }

  openSources(projectId: string, threadId: string): void {
    this.tabContexts.openSources(projectId, threadId)
  }

  openOven(projectId: string, threadId: string): void {
    this.tabContexts.openOven(projectId, threadId)
  }

  openGit(projectId: string, threadId: string): void {
    this.tabContexts.openGit(projectId, threadId)
  }

  openActions(projectId: string, threadId: string): void {
    this.tabContexts.openActions(projectId, threadId)
  }

  /** Whether the in-app browser can take a page right now. False while no
   *  project thread is active to own the tab, which is every surface outside the
   *  workspace until a project-less global browser exists. */
  get canOpenBrowserTab(): boolean {
    return this.browser.canOpen
  }

  openBrowser(url: string, requestedTabId?: string): string | null {
    return this.browser.open(url, requestedTabId)
  }

  openBrowserForContext(
    url: string,
    projectId: string,
    threadId: string,
    requestedTabId?: string,
    reveal = false,
    boxId?: string | null
  ): string {
    return this.browser.openForContext(url, projectId, threadId, requestedTabId, reveal, boxId)
  }

  /** The label of a conversation scope's own box, for the thread browser's box
   *  control: a project's name, an assistant's name, or a chat's title. */
  browserScopeBoxLabel(projectId: string, threadId: string): string {
    return this.threadBrowserScopeLabel(projectId, threadId)
  }

  /**
   * Reopen one thread-browser tab in another box, applying the choice to the
   * conversation's later tabs too. Null names the scope's own jar. Returns the
   * replacement tab id, or null when the tab is gone or already in that box.
   */
  setBrowserTabBox(tabId: string, boxId: string | null): string | null {
    return this.browser.reopenInBox(tabId, boxId)
  }

  /**
   * Reopen the most recently closed browser tab of the conversation on screen,
   * restoring its Back/Forward history. Session-scoped: quitting the app clears
   * what can be reopened. Returns the reopened tab id, or null when this
   * conversation has nothing to reopen.
   */
  reopenClosedBrowserTab(): string | null {
    return this.browser.reopenLastClosedTab()
  }

  /**
   * Give one sidebar browser tab the icon its address is known by, when the app
   * has no page to read one from (see `SidebarBrowserTabs.ensureFavicon`). The
   * strip draws this for every tab it shows, and the answer is written down with
   * the tab list.
   */
  ensureBrowserTabFavicon(tabId: string): void {
    void this.browser.ensureFavicon(tabId)
  }

  updateBrowserTab(tabId: string, url: string, title?: string, favicon?: string | null): void {
    this.browser.updateTab(tabId, url, title, favicon)
  }

  /** Live audio and capture state of a browser tab, as the tab strips read it. */
  browserRuntime(tabId: string): BrowserTabRuntime {
    return this.browser.runtimeFor(tabId)
  }

  /** Whether main last reported this browser tab's page as still loading. */
  browserTabLoading(tabId: string): boolean {
    return this.browser.loadingFor(tabId)
  }

  /**
   * Put one sidebar browser tab's page to sleep, keeping its row.
   *
   * Returns whether the page was released: the tab menu offers this and the idle
   * clock runs it on its own, and both refuse the same tabs (one already asleep, a
   * blank tab, or the page a surface is showing).
   */
  hibernateBrowserTab(tabId: string): boolean {
    return this.browser.hibernate(tabId)
  }

  /** Mute or unmute one browser tab's audio output. */
  toggleBrowserTabMute(tabId: string): void {
    this.browser.toggleMute(tabId)
  }

  /** Apply a live page snapshot: the tab's identity, and its audio and capture
   *  state. The browser store already applies every `browser:state` event; this
   *  entry point is for a surface that also receives one directly, so the tab
   *  strip still shows the audio state of a tab that main kept alive across a
   *  renderer reload. */
  applyBrowserPageState(state: BrowserPageState): void {
    this.browser.applyPageState(state)
  }

  removeProjectBrowsers(projectId: string): string[] {
    return this.browser.removeForProject(projectId)
  }

  removeThreadBrowsers(projectId: string, threadId: string): string[] {
    return this.browser.removeForThread(projectId, threadId)
  }

  /**
   * The browser surface a conversation's tabs belong to.
   *
   * The same identity the strip groups its tabs by (see
   * `threadBrowserScopeId`), exposed because the browsing history files its lists
   * under it: a history and the strip it belongs to must agree on what "this
   * browser" is, or a page could be remembered by a browser that is not showing
   * it.
   */
  browserScopeIdFor(projectId: string, threadId: string): string {
    return this.threadBrowserScopeId(projectId, threadId)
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
    this.tabContexts.openThreadNote(projectId, threadId, threadTitle, options)
  }

  /**
   * The note docked for one subject, read directly from its own context rather
   * than from the active one.
   *
   * The global browser view is not a workspace thread context, so its notes are
   * keyed by browser tab and live outside whatever context is active. This is
   * the read the browser rail uses; the workspace reads its own active context
   * through `sidebarTabs`.
   */
  noteTabFor(projectId: string, threadId: string): ThreadNoteContextTab | null {
    const tab = this.tabContexts
      .contextFor(projectId, threadId)
      ?.tabs.find((candidate) => candidate.kind === 'thread-note')
    return tab?.kind === 'thread-note' ? tab : null
  }

  /** Create and load a subject's note tab without focusing it. See `noteTabFor`
   *  for why the browser view needs a read that does not steal focus. */
  ensureNoteTab(projectId: string, threadId: string, threadTitle: string): void {
    this.tabContexts.ensureThreadNote(projectId, threadId, threadTitle)
  }

  openCloudDeployments(projectId: string, threadId: string): void {
    this.tabContexts.openCloudDeployments(projectId, threadId)
  }

  /** Open (or focus) the chooser tab and report which tab it is, so a surface
   *  that is showing one specific tab can follow it there. */
  openDisplayChooser(projectId: string, threadId: string): string {
    return this.tabContexts.openDisplayChooser(projectId, threadId)
  }

  openDisplayTarget(
    projectId: string,
    threadId: string,
    target: DisplayTarget,
    options: { focus?: boolean } = {}
  ): void {
    this.tabContexts.openDisplayTarget(projectId, threadId, target, options)
  }

  /** Every display tab mirroring a device, in whichever project's dock it sits. */
  mirroredDisplayTabs(): MirroredDisplay[] {
    return this.tabContexts.mirroredDisplayTabs()
  }

  /** The project that already mirrors this target, when one does. */
  displayTabProjectFor(kind: DisplaySourceKind, sourceId: string): string | null {
    return this.tabContexts.displayTabProjectFor(kind, sourceId)
  }

  applyDisplayTarget(
    projectId: string,
    threadId: string,
    tabId: string,
    target: DisplayTarget
  ): void {
    this.tabContexts.applyDisplayTarget(projectId, threadId, tabId, target)
  }

  /** Send a display tab back to the chooser, for a device that is no longer there. */
  rechooseDisplayTarget(projectId: string, threadId: string, tabId: string): void {
    this.tabContexts.rechooseDisplayTarget(projectId, threadId, tabId, { focus: false })
  }

  /**
   * Dock the coordinator for a thread. The title tracks the coordination kind
   * (Assignment vs Achievement vs Audit), so an existing tab is re-titled rather than
   * duplicated when a thread switches modes.
   */
  openCoordinator(projectId: string, threadId: string, title: string): void {
    this.tabContexts.openCoordinator(projectId, threadId, title)
  }

  /** Dock a row's coordinator board in the context of the thread on screen.
   *  A spawned thread in another project keeps the board it came from. */
  openCoordinatorRow(
    anchorProjectId: string,
    anchorThreadId: string,
    rowProjectId: string,
    rowThreadId: string,
    title: string
  ): void {
    this.tabContexts.openCoordinatorRow(
      anchorProjectId,
      anchorThreadId,
      rowProjectId,
      rowThreadId,
      title
    )
  }

  /** Whether the coordinator tab is already docked for a thread. */
  hasCoordinator(projectId: string, threadId: string): boolean {
    return this.tabContexts.hasCoordinator(projectId, threadId)
  }

  /** Close the coordinator tab for a thread whose coordination ended, e.g.
   *  the Independent Audit switch was turned off before its first run. The
   *  whole sidebar shell closes with the tab, not just the panel. */
  closeCoordinator(projectId: string, threadId: string): void {
    this.tabContexts.closeCoordinator(projectId, threadId)
  }

  /** Dock the assistant knowledge panel for an assistant (one panel per assistant). */
  openAssistantKnowledge(
    projectId: string,
    threadId: string,
    assistantId: string | null,
    title: string
  ): void {
    this.tabContexts.openAssistantKnowledge(projectId, threadId, assistantId, title)
  }

  openMemory(
    projectId: string,
    threadId: string,
    section?: MemorySection,
    assistantId?: string
  ): void {
    this.tabContexts.openMemory(projectId, threadId, section, assistantId)
  }

  toggleNotifications(): void {
    this.notificationsVisible = !this.notificationsVisible
    if (this.notificationsVisible) {
      // A panel the user closed a moment ago reopens on the same filter, so
      // switching to Done and coming straight back stays on Done. Only a panel
      // left closed for longer than the grace window, or one this session never
      // closed at all, opens on All: one list holding every kind and family is
      // the panel's home now.
      const hiddenFor = Date.now() - this.notificationsHiddenAt
      if (this.notificationsHiddenAt === 0 || hiddenFor > NOTIFICATION_PANEL_TAB_GRACE_MS) {
        notificationPanelState.resetFilters()
      }
      this.stickyNotesVisible = false
      if (this.browser.visible) this.browser.detachView()
      this.browser.visible = false
      this.attentionScope = null
    }
  }

  /** Toggle sticky notes in the shared right sidebar. */
  toggleStickyNotes(): void {
    if (this.stickyNotesVisible) {
      this.hide()
      return
    }
    this.showStickyNotes()
  }

  /** Show sticky notes from a host's own right sidebar tab strip. */
  showStickyNotes(): void {
    this.stickyNotesVisible = true
    this.notificationsVisible = false
    this.attentionScope = null
    this.lastRegion = 'sticky-notes'
    if (this.browser.visible) this.browser.detachView()
    this.browser.visible = false
    const context = this.tabContexts.activeProjectContext
    if (context) context.visible = false
  }

  /**
   * Show or hide the auto-resolved decision panel for one conversation.
   * Notifications and the decision panel are both rail surfaces, so opening one
   * closes the other and detaches the browser view, exactly as the notifications
   * toggle does, so a stale native view can never float over the panel.
   */
  toggleAttention(projectId: string, threadId: string): void {
    if (this.attentionScope?.projectId === projectId && this.attentionScope.threadId === threadId) {
      this.attentionScope = null
      return
    }
    this.openAttention(projectId, threadId)
  }

  /** Reveal the decision panel for one conversation and make it the active surface. */
  openAttention(projectId: string, threadId: string): void {
    this.attentionScope = { projectId, threadId }
    if (this.browser.visible) this.browser.detachView()
    this.browser.visible = false
    this.notificationsVisible = false
    this.stickyNotesVisible = false
  }

  /**
   * Close the decision panel. Called when its scope has nothing left to show:
   * the rail icon goes with the last unread decision, so the panel must not
   * linger on its empty state.
   */
  closeAttention(): void {
    this.attentionScope = null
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
    return this.tabContexts.openTemporaryChat(
      projectId,
      threadId,
      mode,
      selection,
      initialContext,
      settings,
      selectionAttached,
      autoPrompt,
      sourceRequestId
    )
  }

  /** Reveal the sidebar and focus one of the thread's temporary-chat tabs,
   *  the deep-link target for a side-chat notification. Returns false when
   *  the tab no longer exists (closed or never opened), so the caller can
   *  drop the unread badge instead of leaving it stuck. */
  focusTemporaryChat(projectId: string, threadId: string, temporaryChatId: string): boolean {
    return this.tabContexts.focusTemporaryChat(projectId, threadId, temporaryChatId)
  }

  touchTemporaryChat(
    tab: TemporaryChatContextTab,
    expiresAt = Date.now() + TEMPORARY_CHAT_INACTIVITY_MS
  ): void {
    this.tabContexts.touchTemporaryChat(tab, expiresAt)
  }

  /** Drop the unread mark of the side chat on screen, used when the window
   *  regains focus with that chat already open. */
  clearOnScreenTemporaryChatUnread(): void {
    this.tabContexts.clearOnScreenTemporaryChatUnread()
  }

  expireTemporaryChat(tab: TemporaryChatContextTab, closeRemote = true): void {
    this.tabContexts.expireTemporaryChat(tab, closeRemote)
  }

  restartTemporaryChat(tab: TemporaryChatContextTab): void {
    this.tabContexts.restartTemporaryChat(tab)
  }

  openPrimaryTerminal(projectId: string, threadId: string): void {
    this.tabContexts.openPrimaryTerminal(projectId, threadId)
  }

  openNewTerminal(projectId: string, threadId: string): string {
    return this.tabContexts.openNewTerminal(projectId, threadId)
  }

  /** Open a new terminal tab whose shell starts in `directory` (project-relative). */
  openTerminalAt(projectId: string, threadId: string, directory: string): string {
    return this.tabContexts.openTerminalAt(projectId, threadId, directory)
  }

  openDebugger(projectId: string, threadId: string): void {
    this.tabContexts.openDebugger(projectId, threadId)
  }

  openSubagent(
    projectId: string,
    threadId: string,
    partId: string,
    activity: AgentSubagentActivity
  ): void {
    this.tabContexts.openSubagent(projectId, threadId, partId, activity)
  }

  updateSubagent(
    projectId: string,
    threadId: string,
    partId: string,
    activity: AgentSubagentActivity
  ): void {
    this.tabContexts.updateSubagent(projectId, threadId, partId, activity)
  }

  /** Keep the app-owned draft run's live work on its already-open tab. */
  updateSubagentDraftTrace(
    projectId: string,
    threadId: string,
    partId: string,
    trace: AgentPart[]
  ): void {
    this.tabContexts.updateSubagentDraftTrace(projectId, threadId, partId, trace)
  }

  focus(id: string): void {
    if (id === STICKY_NOTES_TAB.id) {
      this.showStickyNotes()
      return
    }
    if (this.browser.has(id)) {
      this.browser.focus(id)
      return
    }
    this.tabContexts.focusTab(id)
  }

  /**
   * Close every browser tab the active conversation shows, in main and in the
   * strip.
   *
   * A project's threads share one browser tab list, and a conversation container
   * such as an assistant shares one across its threads, so the tabs the rail
   * shows are not always the ones the thread on screen opened. Closing by the
   * thread on screen left every tab opened by a sibling thread behind, which is
   * what made the rail's "close all tabs" look like it did nothing. The scope
   * pairs below are taken from the tabs actually shown, so the destroy and the
   * row removal cover exactly that list.
   */
  async closeActiveBrowserTabs(): Promise<void> {
    const scopes: { projectId: string; threadId: string }[] = []
    for (const tab of this.browser.activeTabs) {
      if (
        scopes.some((scope) => scope.projectId === tab.projectId && scope.threadId === tab.threadId)
      )
        continue
      scopes.push({ projectId: tab.projectId, threadId: tab.threadId })
    }
    for (const { projectId, threadId } of scopes) {
      await invoke('browser:destroyThread', projectId, threadId)
      this.browser.removeForThread(projectId, threadId)
    }
  }

  close(id: string): void {
    if (id === STICKY_NOTES_TAB.id) {
      this.hide()
      return
    }
    if (id === NOTIFICATIONS_TAB.id) {
      this.notificationsVisible = false
      return
    }
    if (id === ATTENTION_TAB_ID) {
      this.attentionScope = null
      return
    }
    if (this.browser.has(id)) {
      this.browser.close(id)
      return
    }
    this.tabContexts.closeContextTab(id)
  }

  /** Signal Workspace to close the active tab of `region` through its
   *  confirmation flow (unsaved-file dialog). The tab is not closed here,
   *  Workspace decides. Returns whether a closeable tab was actually found: a
   *  request for a region that is not on screen (or holds no tab) is dropped
   *  instead of arming a close the user never asked for. */
  requestCloseActiveTab(region: 'sidebar' | 'dock' = 'sidebar'): boolean {
    const tabId = this.closeShortcutTabFor(region)
    if (!tabId) return false
    this.closeShortcutTabId = tabId
    this.closeActiveTabRequest += 1
    return true
  }

  /** The active tab a close-shortcut request for `region` targets, or null when
   *  that surface is off screen: a collapsed bottom dock and a hidden right
   *  sidebar both keep their tabs in memory, and the shortcut must never close
   *  a tab the user cannot see. */
  private closeShortcutTabFor(region: 'sidebar' | 'dock'): string | null {
    if (region === 'dock') return this.terminalDockVisible ? this.terminalActiveTabId : null
    return this.sidebarVisible ? this.sidebarActiveTabId : null
  }

  /** Take the tab id of the pending close-shortcut request, if one is waiting.
   *  One request is served once; a consumer that asks again gets nothing, so
   *  closing a tab can never cascade into closing the next active one. */
  consumeCloseActiveTabRequest(): string | null {
    if (this.consumedCloseActiveTabRequestCount === this.closeActiveTabRequest) return null
    this.consumedCloseActiveTabRequestCount = this.closeActiveTabRequest
    return this.closeShortcutTabId
  }

  reorder(id: string, targetId: string, position: 'before' | 'after'): void {
    if (this.browser.has(id)) {
      this.browser.reorder(id, targetId, position)
      return
    }
    this.tabContexts.reorderContextTab(id, targetId, position)
  }

  setWidth(width: number): void {
    this.width = Math.min(
      Math.max(width, CONTEXT_SIDEBAR_MIN_WIDTH),
      contextSidebarMaxWidth(currentViewportWidth())
    )
  }

  /**
   * The width to paint the rail at in a viewport of `viewportWidth`.
   *
   * The stored width is the user's preference and survives a window resize, so a
   * surface that paints the rail reads it through here instead of using the raw
   * value: a window that shrank must never let the rail keep claiming room the
   * surface beside it needs. Surfaces that clamp in CSS already (the workspace
   * grid) may keep doing so; this is the same rule stated in pixels.
   */
  widthForViewport(viewportWidth: number = currentViewportWidth()): number {
    return Math.min(this.width, contextSidebarMaxWidth(viewportWidth))
  }

  setTerminalHeight(height: number): void {
    this.terminalHeight = Math.max(
      TERMINAL_DOCK_MIN_HEIGHT,
      Math.min(height, TERMINAL_DOCK_MAX_HEIGHT)
    )
  }
}

export const contextSidebarState = new ContextSidebarState()
