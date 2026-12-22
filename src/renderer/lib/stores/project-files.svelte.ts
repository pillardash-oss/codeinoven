import { mapInBatches } from '$shared/bounded-work'
import { ovenRootKey, ovenRootThread } from '$lib/oven-root-target'
import type {
  DirectoryPreviewSession,
  ProjectDirectorySize,
  ProjectFileDropResult,
  ProjectFileEntry,
  ProjectFileInfo,
  ProjectFileTransferMode
} from '$shared/types'
import { usesThreadWorkspaceMount } from '$shared/types'
import type { CloseConfirmationFile } from '$shared/ipc-contract'
import { invoke, invokeAtOvenRoot } from '$lib/ipc.svelte'
import { contextSidebarState, type FilesContextTab } from '$lib/stores/context-sidebar.svelte'
import { fileExplorerStore } from '$lib/stores/file-explorer.svelte'
import { gitState } from '$lib/stores/git.svelte'
import { workspaceState } from '$lib/stores/workspace.svelte'
import { scopeState } from '$lib/stores/scope.svelte'
import { scopeRootIdentity } from '$shared/types'
import {
  isDocumentPreviewMime,
  isImageMime,
  isMarkdownPreviewPath,
  isPdfMime,
  isSvgMime,
  mimeFromPath,
  supportsFilePreview
} from '$lib/mime'
import { ProjectFilesExplorer } from './project-files-explorer.svelte'
import {
  createProjectFilesState,
  directoriesToRefresh,
  documentViewFor,
  errorMessage,
  followingDocumentView,
  hasNoTextSource,
  normalizeProjectFileView,
  openDocumentView,
  stickyDocumentView,
  type DocumentViewContext,
  type ProjectFileClipboard,
  type ProjectFileTab,
  type ProjectFileView,
  type ProjectFilesState
} from './project-files-state'

export type {
  ProjectFileClipboard,
  ProjectFileSession,
  ProjectFilesState,
  ProjectFileTab,
  ProjectFileView
} from './project-files-state'
export { createProjectFilesState } from './project-files-state'

class ProjectFilesWorkspace {
  private projects: Record<string, ProjectFilesState> = $state({})
  /** Conversation whose own workspace directory each project's file tree is
   *  mounted on right now. Lives outside the states because it is what selects
   *  which state applies: a hidden conversation container is one project holding
   *  many independent conversations, and each of them browses its own directory. */
  private mountThreads: Record<string, string | null> = $state({})

  private explorer = new ProjectFilesExplorer({
    stateFor: (projectId) => this.ensureState(projectId),
    existingState: (projectId) => this.projects[this.cacheKey(projectId)],
    stateKeyFor: (projectId) => this.cacheKey(projectId),
    scopeFor: (projectId) => this.scopeFor(projectId),
    scopeRootIdentityFor: (projectId, scopeBucketId) =>
      scopeRootIdentity(scopeState.bucketFor(projectId, scopeBucketId)?.root),
    threadArg: (projectId) => this.threadArg(projectId),
    mountKeyFor: (projectId) => this.mountKeyFor(projectId),
    openFile: (projectId, path) => this.openFile(projectId, path),
    refresh: (projectId) => this.refresh(projectId)
  })

  get clipboard(): ProjectFileClipboard | null {
    return this.explorer.clipboard
  }

  set clipboard(value: ProjectFileClipboard | null) {
    this.explorer.clipboard = value
  }

  /** The state key one project's file surface lives under.
   *
   *  A real project's threads share its workspace, so they share one surface and
   *  a file the user opened in one thread is still open in the next. A hidden
   *  conversation container (a chat, an assistant task, a browser conversation)
   *  mounts each conversation's own workspace directory instead, so the open
   *  files, their editor sessions, and the cached listings belong to the
   *  conversation that read them and never surface in another one. */
  private cacheKey(projectId: string): string {
    const ovenKey = ovenRootKey(projectId)
    if (ovenKey) return ovenKey
    if (!usesThreadWorkspaceMount(projectId)) return projectId
    return `${projectId}::${this.mountThread(projectId) ?? ''}`
  }

  /** The conversation the project's file surface is mounted on right now. */
  private mountThread(projectId: string): string | null {
    return this.mountThreads[projectId] ?? null
  }

  private scopeFor(projectId: string): string {
    return ovenRootKey(projectId) ?? workspaceState.activeScopeBucketIdFor(projectId)
  }

  /** Internal cache/invalidation key that also distinguishes which conversation
   *  workspace mount (if any) the cached listings belong to. Never sent over
   *  IPC, so the `thread:` prefix is safe here. */
  private mountKeyFor(projectId: string): string {
    const ovenKey = ovenRootKey(projectId)
    if (ovenKey) return ovenKey
    const threadId = this.mountThread(projectId)
    if (threadId && usesThreadWorkspaceMount(projectId)) return `thread:${threadId}`
    return this.scopeFor(projectId)
  }

  /** Register the conversation whose own workspace directory the file tree is
   *  mounted on (a chat's artifact directory or an assistant task's working
   *  directory). Each conversation keeps its own surface, so switching
   *  conversations shows that conversation's files instead of the last one's. */
  setThreadMount(projectId: string, threadId: string | null): void {
    if (this.mountThread(projectId) === threadId) return
    this.mountThreads[projectId] = threadId
    this.ensureState(projectId).mountThreadId = threadId
  }

  /** Optional trailing thread-mount argument for `projectFiles:*` invokes. */
  private threadArg(projectId: string): string | undefined {
    const ovenThread = ovenRootThread(projectId)
    if (ovenThread) return ovenThread.id
    return this.mountThread(projectId) ?? undefined
  }

  ensureState(projectId: string): ProjectFilesState {
    const key = this.cacheKey(projectId)
    const existing = this.projects[key]
    if (existing) {
      // Repair any view name an open tab kept from before the annotated preview
      // merged into `preview`, so the tab renders and can be searched again.
      for (const tab of existing.tabs) tab.view = normalizeProjectFileView(tab.view)
      return existing
    }
    const state = createProjectFilesState(projectId)
    const ovenThread = ovenRootThread(projectId)
    state.ovenThreadId = ovenThread?.id
    state.ovenId = ovenThread?.settings?.ovenId
    state.mountThreadId = this.mountThread(projectId)
    this.projects[key] = state
    this.explorer.markPendingRestore(key)
    return state
  }

  getState(projectId: string): ProjectFilesState {
    const state = this.projects[this.cacheKey(projectId)]
    if (!state) throw new Error(`Project files were not prepared: ${projectId}`)
    return state
  }

  /** Whether the file at `path` has unsaved edits in the project's file state.
   *  A pure read that never creates state, so surfaces outside the files panel
   *  (a sidebar tab strip) can ask safely. False when the project was never
   *  prepared or the file has no editable session. */
  isDirty(projectId: string, path: string | null): boolean {
    if (!path) return false
    const session = this.projects[this.cacheKey(projectId)]?.sessions[path]
    return session ? session.draft !== session.source.content : false
  }

  /** Whether the full screen file viewer is open.
   *
   * The viewer's modal is rendered from the files panel inside the right
   * sidebar, so that panel has to stay mounted for as long as this holds: what
   * unmounts the panel takes the modal with it, and removing the surface leaves
   * the window showing whatever is behind it until the panel returns. A pure
   * read that never creates state, so the shell can ask on every layout pass. */
  get fullscreenOpen(): boolean {
    return Object.values(this.projects).some((state) => state.fullscreenActive)
  }

  setLastTurnOnly(projectId: string, value: boolean): void {
    this.explorer.setLastTurnOnly(projectId, value)
  }

  loadDirectory(
    projectId: string,
    directory: string,
    force = false,
    options: { silent?: boolean } = {}
  ): Promise<void> {
    return this.explorer.loadDirectory(projectId, directory, force, options)
  }

  /** Whether the cached listings describe the mount the tree should now render.
   *  A mounted file tree reads this to warn that it is still showing another
   *  scope's root after the open thread moved to a different worktree. */
  listingsMatchMount(projectId: string): boolean {
    return this.explorer.listingsMatchMount(projectId)
  }

  /** Refresh the explorer's listings in the background whenever the tree shows
   *  up, so the files it lists are the ones on disk now instead of the ones that
   *  were there when it was last open. Deliberately fire-and-forget: the tree
   *  keeps its current listing on screen while the reads run, and nothing about
   *  opening the panel waits on them. */
  refreshOnOpen(projectId: string): void {
    void this.explorer.refreshOpenListings(projectId)
  }

  toggleDirectory(projectId: string, directory: string): Promise<void> {
    return this.explorer.toggleDirectory(projectId, directory)
  }

  /** Collapse every expanded folder in the tree. */
  collapseAllDirectories(projectId: string): void {
    this.explorer.collapseAllDirectories(projectId)
  }

  /** Expand a batch of directories (e.g. every ancestor of search results) and
   *  load their contents in parallel. The explorer snapshot is persisted once
   *  after the whole batch instead of once per directory, persisting per
   *  expansion serialized the full snapshot to localStorage on every folder and
   *  froze the renderer during searches on large trees.
   *
   *  `persist` is false for search-driven expansions: they are transient view
   *  state, and persisting them would leave huge subtrees (e.g. `.cio`) marked
   *  expanded across sessions, which slows every later tree render. */
  expandAndLoadDirectories(
    projectId: string,
    directories: string[],
    persist = true
  ): Promise<void> {
    return this.explorer.expandAndLoadDirectories(projectId, directories, persist)
  }

  /** Collapse a batch of directories without loading anything (used to revert
   *  transient search-driven expansions when the filter closes). */
  collapseDirectories(projectId: string, directories: string[], persist = true): void {
    this.explorer.collapseDirectories(projectId, directories, persist)
  }

  /** Expand every folder in the tree, loading their contents recursively. */
  expandAllDirectories(projectId: string): Promise<void> {
    return this.explorer.expandAllDirectories(projectId)
  }

  setClipboard(projectId: string, paths: string[], mode: ProjectFileTransferMode): void {
    this.explorer.setClipboard(projectId, paths, mode)
  }

  setSelection(projectId: string, paths: string[]): void {
    this.explorer.setSelection(projectId, paths)
  }

  clearSelection(projectId: string): void {
    this.explorer.clearSelection(projectId)
  }

  toggleSelection(projectId: string, path: string): void {
    this.explorer.toggleSelection(projectId, path)
  }

  setSelectionAnchor(projectId: string, path: string | null): void {
    this.explorer.setSelectionAnchor(projectId, path)
  }

  createFile(projectId: string, directory: string, name: string): Promise<void> {
    return this.explorer.createFile(projectId, directory, name)
  }

  createDirectory(projectId: string, directory: string, name: string): Promise<void> {
    return this.explorer.createDirectory(projectId, directory, name)
  }

  renameFile(projectId: string, path: string, name: string): Promise<void> {
    return this.explorer.renameFile(projectId, path, name)
  }

  deleteFile(projectId: string, path: string): Promise<void> {
    return this.explorer.deleteFile(projectId, path)
  }

  deletePaths(projectId: string, paths: string[]): Promise<void> {
    return this.explorer.deletePaths(projectId, paths)
  }

  pasteFile(projectId: string, destinationDirectory: string): Promise<void> {
    return this.explorer.pasteFile(projectId, destinationDirectory)
  }

  /** Copy external absolute paths (files or folders) into a project directory. */
  importExternalPaths(
    projectId: string,
    sourcePaths: string[],
    destinationDirectory: string
  ): Promise<ProjectFileEntry[]> {
    return this.explorer.importExternalPaths(projectId, sourcePaths, destinationDirectory)
  }

  dropExternalPaths(
    projectId: string,
    sourcePaths: string[],
    destinationDirectory: string
  ): Promise<ProjectFileDropResult[]> {
    return this.explorer.dropExternalPaths(projectId, sourcePaths, destinationDirectory)
  }

  fileInfo(projectId: string, path: string): Promise<ProjectFileInfo> {
    return this.explorer.fileInfo(projectId, path)
  }

  /** Offer copied entries to the OS clipboard as real files, so the copy can
   *  leave the app; the tags travel with them for the in-app composer. */
  copyPathsToClipboard(projectId: string, paths: string[], text: string): Promise<void> {
    return this.explorer.copyPathsToClipboard(projectId, paths, text)
  }

  /** Start a native drag of the given entries, addressed the way every other
   *  file operation addresses this tree: the scope it is showing and, for a
   *  chat, an assistant task or a browser tab, the mounted conversation whose
   *  own workspace directory is the root. */
  startFileDrag(projectId: string, paths: string[]): void {
    window.api.startFileDrag(projectId, paths, this.scopeFor(projectId), this.threadArg(projectId))
  }

  /** Total bytes plus file and folder counts below a directory, walked on
   *  demand. Only the File info surface asks for it. */
  directorySize(projectId: string, path: string): Promise<ProjectDirectorySize> {
    return this.explorer.directorySize(projectId, path)
  }

  /**
   * Serve a project directory (or the directory holding one HTML file) from a
   * loopback origin so a page's own scripts, stylesheets, and relative and
   * absolute asset URLs all resolve. Returns the URL to open in a browser.
   */
  openDirectoryPreview(projectId: string, path: string): Promise<DirectoryPreviewSession> {
    return this.explorer.openDirectoryPreview(projectId, path)
  }

  /**
   * What the open-view decision needs to know about this project: the view the
   * reader chose for Markdown, remembered per project.
   */
  private documentViewContext(projectId: string): DocumentViewContext {
    return { markdownView: fileExplorerStore.project(projectId).markdownView }
  }

  /**
   * Remember the view the reader picked for a Markdown document, so opening the
   * next one never drags them out of the view they chose. Every other file kind
   * keeps its own default, which is why only Markdown is recorded.
   */
  rememberDocumentView(projectId: string, path: string, view: ProjectFileView): void {
    if (!isMarkdownPreviewPath(path)) return
    if (view !== 'preview' && view !== 'source') return
    fileExplorerStore.update(projectId, { markdownView: view })
  }

  async openFile(
    projectId: string,
    path: string,
    preferredView?: ProjectFileView,
    focusLine?: number
  ): Promise<void> {
    if (await this.focusOpenFileTab(projectId, path, focusLine)) {
      // Double-clicking (or otherwise opening in normal mode) a file that is
      // already open as a preview tab pins it. focusOpenFileTab only focuses,
      // so without this the preview flag survived and the next single-click
      // kept replacing the tab instead of opening a new preview beside it.
      this.pinTab(projectId, `working:${path}`)
      return
    }
    await this.openWorkingTab(
      projectId,
      path,
      preferredView ?? openDocumentView(path, this.documentViewContext(projectId)),
      false,
      focusLine
    )
  }

  /** Open a file in preview mode: a transient tab (italicised title) that is
   *  replaced the next time another file is previewed. Double-clicking a file
   *  (or opening it again in normal mode) pins it as a permanent tab. When the
   *  user is already viewing a file in preview mode and the new file also
   *  supports preview, the new file opens straight in preview mode instead of
   *  falling back to the default view. */
  async openFilePreview(projectId: string, path: string): Promise<void> {
    const state = this.ensureState(projectId)
    if (await this.focusOpenFileTab(projectId, path)) return
    const previewTab = state.tabs.find(
      (candidate) => candidate.origin === 'working' && candidate.preview
    )
    if (previewTab) {
      await this.replaceWorkingTab(projectId, previewTab, path, true)
      return
    }
    const activeTab = state.tabs.find((candidate) => candidate.id === state.activeTabId)
    await this.openWorkingTab(
      projectId,
      path,
      followingDocumentView(activeTab?.view, path, this.documentViewContext(projectId)),
      true
    )
  }

  /** Focus an existing sidebar file tab by path before any caller creates a
   *  working-file tab. This also reuses checkpoint tabs, while preferring the
   *  currently active match and then the ordinary working-file tab. */
  private async focusOpenFileTab(
    projectId: string,
    path: string,
    focusLine?: number
  ): Promise<boolean> {
    const matchingTabs = contextSidebarState.tabs.filter(
      (tab): tab is FilesContextTab =>
        tab.kind === 'files' &&
        tab.projectId === projectId &&
        tab.path === path &&
        tab.fileTabId !== null
    )
    if (matchingTabs.length === 0) return false

    const activeTab = contextSidebarState.activeTab
    const target =
      (activeTab?.kind === 'files' && matchingTabs.find((tab) => tab.id === activeTab.id)) ||
      matchingTabs.find((tab) => tab.fileTabId === `working:${path}`) ||
      matchingTabs.at(-1)
    if (!target?.fileTabId) return false

    const state = this.ensureState(projectId)
    const fileTab = state.tabs.find((tab) => tab.id === target.fileTabId)
    if (!fileTab) return false
    state.activeTabId = fileTab.id
    if (focusLine !== undefined && fileTab.origin === 'working') {
      fileTab.view = 'source'
      fileTab.focusCharacter = undefined
      fileTab.focusLine = Math.max(1, Math.floor(focusLine))
      fileTab.focusLineRequest += 1
    }
    // Opening a file re-reads the disk version even when its tab is already
    // the active one: an agent write, a git operation or an external editor
    // changes files while the viewer holds them, so re-opening a re-announced
    // report has to show the new content instead of the cached copy. A
    // previewable file has no editable session, so it re-reads its blob (a
    // stable `appfile://` URL would otherwise stay stale); a text session
    // reconciles on mtime/size and keeps unsaved changes (see reconcileFile).
    if (supportsFilePreview(path)) this.reloadPreview(projectId, path)
    if (state.sessions[path]) await this.reconcileFile(projectId, path)
    contextSidebarState.focus(target.id)
    return true
  }

  /** Force a previewable file's media/SVG/PDF/document preview to re-read the
   *  file from disk. These files have no editable text session, so the
   *  ordinary text Reload path does not apply; bumping the reload token
   *  changes the preview URL, which re-creates the element and re-fetches. */
  reloadPreview(projectId: string, path: string): void {
    const state = this.ensureState(projectId)
    state.previewReloadTokens[path] = (state.previewReloadTokens[path] ?? 0) + 1
  }

  /** Reconcile a cached session with the file on disk after navigation.
   *  Cheap first: when mtime and size still match the session's snapshot,
   *  nothing happens. When the file moved on, a not-dirty session is silently
   *  re-read (navigation reloads the file); a session with unsaved changes is
   *  flagged stale so the viewer can show the "Viewing an older version"
   *  alert instead of clobbering the draft. */
  private async reconcileFile(projectId: string, path: string): Promise<void> {
    const state = this.ensureState(projectId)
    const session = state.sessions[path]
    if (!session) return
    try {
      const info = await invoke(
        'projectFiles:info',
        projectId,
        path,
        this.scopeFor(projectId),
        this.threadArg(projectId)
      )
      if (info.modifiedAt === session.source.modifiedAt && info.size === session.source.size) {
        delete state.staleFiles[path]
        return
      }
      const source = await invoke(
        'projectFiles:read',
        projectId,
        path,
        this.scopeFor(projectId),
        this.threadArg(projectId)
      )
      if (!source) return
      const current = state.sessions[path]
      if (!current || current.source.revision === source.revision) {
        delete state.staleFiles[path]
        return
      }
      if (current.draft !== current.source.content) {
        // Unsaved changes must survive: flag the session as viewing an older
        // version so the user can copy their changes and reload explicitly.
        state.staleFiles[path] = true
        return
      }
      state.sessions[path] = {
        source,
        draft: source.content,
        saving: false,
        error: null
      }
      delete state.staleFiles[path]
    } catch {
      // A failed background reconcile keeps the cached session; explicit
      // reloads and saves surface real errors.
    }
  }

  async openCheckpointFile(
    projectId: string,
    checkpointId: string,
    path: string,
    preferredView: ProjectFileView = 'diff'
  ): Promise<void> {
    const state = this.ensureState(projectId)
    const threadId = contextSidebarState.threadIdForProject(projectId)
    if (!threadId) return
    // Keep the viewer's document view sticky while the user walks a checkpoint
    // file list: when the currently active tab is in preview or annotation mode
    // and the new file supports that view, open it the same way instead of the
    // diff view, so the user never has to re-select the mode for every file.
    const activeTab = state.tabs.find((candidate) => candidate.id === state.activeTabId)
    if (preferredView === 'diff') {
      const following = stickyDocumentView(activeTab?.view, path)
      if (following !== 'source') preferredView = following
    }
    const tabId = `checkpoint:${threadId}:${checkpointId}:${path}`
    if (!state.tabs.some((candidate) => candidate.id === tabId)) {
      state.tabs.push({
        id: tabId,
        path,
        origin: 'checkpoint',
        preview: false,
        checkpointId,
        threadId,
        view: preferredView,
        checkpointDiff: null,
        loadingDiff: true,
        focusLine: null,
        focusLineRequest: 0,
        viewport: null,
        handledFocusLineRequest: 0,
        error: null
      })
    }
    const tab = state.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) return
    tab.view = preferredView
    tab.loadingDiff = true
    tab.error = null
    state.activeTabId = tabId
    contextSidebarState.openProjectFile(projectId, threadId, tabId, path)
    try {
      const [diff] = await Promise.all([
        invoke('checkpoint:diff', projectId, threadId, checkpointId, path),
        this.explorer.revealFile(projectId, path)
      ])
      const currentTab = state.tabs.find((candidate) => candidate.id === tabId)
      if (!currentTab) return
      currentTab.checkpointDiff = diff
      const session = state.sessions[path]
      if (
        diff.kind !== 'deleted' &&
        this.loadsTextOnOpen(mimeFromPath(path), preferredView) &&
        (!session || session.draft === session.source.content)
      ) {
        await this.loadCurrentFile(projectId, path)
      } else if (diff.kind !== 'deleted' && session) {
        // Navigating between checkpoint files also reconciles the working
        // session with the disk version (auto-reload or stale flag).
        void this.reconcileFile(projectId, path)
      }
    } catch (error) {
      const currentTab = state.tabs.find((candidate) => candidate.id === tabId)
      if (currentTab) currentTab.error = errorMessage(error)
    } finally {
      const currentTab = state.tabs.find((candidate) => candidate.id === tabId)
      if (currentTab) currentTab.loadingDiff = false
    }
  }

  activateTab(projectId: string, tabId: string): void {
    const state = this.ensureState(projectId)
    if (state.tabs.some((tab) => tab.id === tabId)) state.activeTabId = tabId
  }

  focusLine(projectId: string, tabId: string, line: number, character?: number): void {
    const tab = this.ensureState(projectId).tabs.find((candidate) => candidate.id === tabId)
    if (!tab) return
    tab.view = 'source'
    tab.focusCharacter = character
    tab.focusLine = Math.max(1, Math.floor(line))
    tab.focusLineRequest += 1
  }

  /** Remember where the editor left this tab's caret and scroll position, so
   *  the next mount restores the line the reader was on. */
  setViewport(
    projectId: string,
    tabId: string,
    viewport: { anchor: number; head: number; scrollTop: number }
  ): void {
    const tab = this.ensureState(projectId).tabs.find((candidate) => candidate.id === tabId)
    if (!tab) return
    tab.viewport = {
      anchor: viewport.anchor,
      head: viewport.head,
      scrollTop: viewport.scrollTop
    }
  }

  /** Mark the highest reveal nonce a mount has already shown, so a later
   *  remount does not re-centre on a stale one-shot reveal. */
  markFocusLineHandled(projectId: string, tabId: string, request: number): void {
    const tab = this.ensureState(projectId).tabs.find((candidate) => candidate.id === tabId)
    if (!tab) return
    if (request > tab.handledFocusLineRequest) tab.handledFocusLineRequest = request
  }

  async openLocation(
    projectId: string,
    path: string,
    line: number,
    character: number
  ): Promise<void> {
    await this.openFile(projectId, path, 'source', line)
    const state = this.ensureState(projectId)
    const tab = state.tabs.find((tab) => tab.id === state.activeTabId)
    if (tab?.origin === 'working' && tab.path === path) {
      this.focusLine(projectId, tab.id, line, Math.max(0, Math.floor(character)))
    }
  }

  async swapFile(projectId: string, currentPath: string, nextPath: string): Promise<void> {
    const state = this.ensureState(projectId)
    const currentTabId = `working:${currentPath}`
    const nextTabId = `working:${nextPath}`

    const existingTab = state.tabs.find((t) => t.id === nextTabId)
    if (existingTab) {
      state.activeTabId = nextTabId
      this.remapOrOpenContextTab(projectId, currentTabId, nextTabId, nextPath, existingTab.preview)
      if (state.sessions[nextPath]) void this.reconcileFile(projectId, nextPath)
      return
    }

    const tab = state.tabs.find((t) => t.id === currentTabId)
    if (!tab) return

    tab.id = nextTabId
    tab.path = nextPath
    tab.focusCharacter = undefined
    tab.focusLine = null
    tab.focusLineRequest += 1
    tab.error = null
    const nextMime = mimeFromPath(nextPath)
    tab.view = documentViewFor(tab.view, nextPath, this.documentViewContext(projectId))
    state.activeTabId = nextTabId

    this.remapOrOpenContextTab(projectId, currentTabId, nextTabId, nextPath, tab.preview)

    if (state.sessions[nextPath]) {
      void this.reconcileFile(projectId, nextPath)
      return
    }
    if (!this.loadsTextOnOpen(nextMime, tab.view)) return

    try {
      await this.loadCurrentFile(projectId, nextPath)
    } catch (error) {
      tab.error = errorMessage(error)
    }
  }

  async swapFileSilent(projectId: string, currentPath: string, nextPath: string): Promise<void> {
    const state = this.ensureState(projectId)
    const currentTabId = `working:${currentPath}`
    const nextTabId = `working:${nextPath}`

    const existingTab = state.tabs.find((t) => t.id === nextTabId)
    if (existingTab) {
      state.activeTabId = nextTabId
      if (state.sessions[nextPath]) void this.reconcileFile(projectId, nextPath)
      return
    }

    const tab = state.tabs.find((t) => t.id === currentTabId)
    if (!tab) return

    tab.id = nextTabId
    tab.path = nextPath
    tab.focusCharacter = undefined
    tab.focusLine = null
    tab.focusLineRequest += 1
    tab.error = null
    const nextMime = mimeFromPath(nextPath)
    tab.view = documentViewFor(tab.view, nextPath, this.documentViewContext(projectId))
    state.activeTabId = nextTabId

    if (state.sessions[nextPath]) {
      void this.reconcileFile(projectId, nextPath)
      return
    }
    if (!this.loadsTextOnOpen(nextMime, tab.view)) return

    try {
      await this.loadCurrentFile(projectId, nextPath)
    } catch (error) {
      tab.error = errorMessage(error)
    }
  }

  closeTab(projectId: string, tabId: string): void {
    const state = this.ensureState(projectId)
    const index = state.tabs.findIndex((tab) => tab.id === tabId)
    if (index === -1) return
    const closed = state.tabs[index]
    state.tabs.splice(index, 1)
    if (!state.tabs.some((tab) => tab.path === closed.path)) {
      delete state.sessions[closed.path]
    }
    if (state.activeTabId !== tabId) return
    state.activeTabId = state.tabs[index]?.id ?? state.tabs[index - 1]?.id ?? null
  }

  toggleExplorer(projectId: string): void {
    this.explorer.toggleExplorer(projectId)
  }

  setExplorerWidth(projectId: string, width: number, persist = true): void {
    this.explorer.setExplorerWidth(projectId, width, persist)
  }

  revealDirectory(projectId: string, directory: string): Promise<void> {
    return this.explorer.revealDirectory(projectId, directory)
  }

  revealFile(projectId: string, path: string): Promise<void> {
    return this.explorer.revealFile(projectId, path)
  }

  /** Reveal a file in the tree and bring the tree itself on screen. */
  revealFileInTree(projectId: string, path: string): Promise<void> {
    return this.explorer.revealFileInTree(projectId, path)
  }

  /** Keep a mounted explorer aligned with the active file tab without opening
   *  an explorer that the user chose to hide. */
  focusFileInExplorer(projectId: string, path: string): Promise<void> {
    return this.explorer.focusFileInExplorer(projectId, path)
  }

  /** The tree focused the reveal carried by `focusRequest`; a later panel mount
   *  may align to the active file tab again. */
  acknowledgeReveal(projectId: string, focusRequest: number): void {
    this.explorer.acknowledgeReveal(projectId, focusRequest)
  }

  setRevealedPath(projectId: string, path: string | null): void {
    this.explorer.setRevealedPath(projectId, path)
  }

  markDirectoryExpanded(projectId: string, directory: string): void {
    this.explorer.markDirectoryExpanded(projectId, directory)
  }

  setView(projectId: string, tabId: string, view: ProjectFileView): void {
    const state = this.ensureState(projectId)
    const tab = state.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) return
    tab.view = view
    this.readTextForSourceView(projectId, tab)
  }

  /**
   * Point the tab showing `path` at a view, preferring the tab that is on screen.
   *
   * A document can be asked for in a view by something other than the panel
   * itself (an annotation sends its document to the rendered preview), and by
   * then the tab usually exists: `openFile` focuses an already-open tab without
   * touching the view the reader chose for it, so the view has to be set here.
   */
  setViewForPath(projectId: string, path: string, view: ProjectFileView): void {
    const state = this.ensureState(projectId)
    const active = state.tabs.find(
      (candidate) => candidate.id === state.activeTabId && candidate.path === path
    )
    const tab = active ?? state.tabs.find((candidate) => candidate.path === path)
    if (!tab) return
    tab.view = view
    this.readTextForSourceView(projectId, tab)
  }

  requestFullscreen(projectId: string): void {
    this.ensureState(projectId).fullscreenActive = true
  }

  setFullscreenActive(projectId: string, active: boolean): void {
    this.ensureState(projectId).fullscreenActive = active
  }

  updateDraft(projectId: string, path: string, content: string): void {
    const state = this.ensureState(projectId)
    const session = state.sessions[path]
    if (!session) return
    session.draft = content
    // Editing a preview tab pins it, the user is actively working on the file.
    if (session.draft !== session.source.content) {
      const tab = state.tabs.find(
        (candidate) => candidate.origin === 'working' && candidate.path === path
      )
      if (tab && tab.preview) {
        tab.preview = false
        contextSidebarState.pinProjectFile(projectId, tab.id)
      }
    }
  }

  async save(projectId: string, path: string): Promise<void> {
    const session = this.ensureState(projectId).sessions[path]
    if (!session || session.saving || session.draft === session.source.content) {
      return
    }
    session.saving = true
    session.error = null
    const submittedDraft = session.draft
    try {
      const source = await invoke(
        'projectFiles:save',
        projectId,
        path,
        submittedDraft,
        session.source.revision,
        this.scopeFor(projectId),
        this.threadArg(projectId)
      )
      session.source = source
      if (session.draft === submittedDraft) session.draft = source.content
      // After saving, the session matches the disk version by construction.
      delete this.ensureState(projectId).staleFiles[path]
      // An SVG is text in the editor but renders from its own blob, so a save
      // has to re-read that blob or the viewer keeps showing the old artwork.
      if (isSvgMime(mimeFromPath(path))) this.reloadPreview(projectId, path)
      await this.reconcileConflictAfterSave(projectId, path)
    } catch (error) {
      session.error = errorMessage(error)
    } finally {
      session.saving = false
    }
  }

  /**
   * After a successful editor save, mark the path resolved in git when it was
   * a conflicted file and no conflict markers remain. The main side stages it
   * (`git add`), which clears the unmerged index entry and lets the git panel
   * drop it from the conflicted list.
   */
  private async reconcileConflictAfterSave(projectId: string, path: string): Promise<void> {
    if (gitState.activeProjectId !== projectId) return
    if (!gitState.conflicted.includes(path)) return
    await gitState.resolveConflicted(projectId, path)
  }

  async reload(projectId: string, path: string): Promise<void> {
    const state = this.ensureState(projectId)
    const session = state.sessions[path]
    if (session) session.error = null
    state.loadingPaths[path] = true
    try {
      const source = await invoke(
        'projectFiles:read',
        projectId,
        path,
        this.scopeFor(projectId),
        this.threadArg(projectId)
      )
      if (!source) throw new Error('This file cannot be opened in the sidebar')
      state.sessions[path] = {
        source,
        draft: source.content,
        saving: false,
        error: null
      }
      // The re-read content is current, so any stale-version flag is moot.
      delete state.staleFiles[path]
    } catch (error) {
      if (session) session.error = errorMessage(error)
      else {
        const tab = state.tabs.find((candidate) => candidate.path === path)
        if (tab) tab.error = errorMessage(error)
      }
    } finally {
      delete state.loadingPaths[path]
    }
  }

  async refresh(projectId: string, activePath?: string): Promise<void> {
    const state = this.ensureState(projectId)
    const directories = directoriesToRefresh(state)
    await mapInBatches(directories, 2, (directory) =>
      this.explorer.loadDirectory(projectId, directory, true)
    )
    const path = activePath ?? state.tabs.find((tab) => tab.id === state.activeTabId)?.path
    if (!path) return
    const session = state.sessions[path]
    if (session) {
      if (session.draft === session.source.content) {
        await this.reload(projectId, path)
      }
      return
    }
    // Previewable files without a text session (media, images, SVG, PDF,
    // documents) re-read their preview content instead of being skipped, so
    // Refresh also picks up files that changed on disk.
    if (supportsFilePreview(path)) this.reloadPreview(projectId, path)
  }

  private async openWorkingTab(
    projectId: string,
    path: string,
    preferredView: ProjectFileView,
    preview: boolean,
    focusLine?: number
  ): Promise<void> {
    const mime = mimeFromPath(path)
    if (isPdfMime(mime) || isImageMime(mime) || isDocumentPreviewMime(mime))
      preferredView = 'preview'
    const state = this.ensureState(projectId)
    const tabId = `working:${path}`
    let tab = state.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) {
      tab = {
        id: tabId,
        path,
        origin: 'working',
        preview,
        checkpointId: null,
        threadId: null,
        view: preferredView,
        checkpointDiff: null,
        loadingDiff: false,
        focusLine: null,
        focusLineRequest: 0,
        viewport: null,
        handledFocusLineRequest: 0,
        error: null
      }
      state.tabs.push(tab)
    } else {
      tab.preview = preview
      tab.view = preferredView
      tab.error = null
    }
    if (focusLine !== undefined) {
      tab.focusLine = Math.max(1, Math.floor(focusLine))
      tab.focusLineRequest += 1
    }
    state.activeTabId = tabId
    const threadId = contextSidebarState.threadIdForProject(projectId)
    if (threadId) contextSidebarState.openProjectFile(projectId, threadId, tabId, path, preview)
    if (state.sessions[path]) return
    if (!this.loadsTextOnOpen(mime, preferredView)) return

    try {
      await this.loadCurrentFile(projectId, path)
    } catch (error) {
      tab.error = errorMessage(error)
    }
  }

  /** Point a working tab at a different path, keeping its position in the tab
   *  strip and its preview/normal mode. Used to swap a preview tab to a newly
   *  clicked file. */
  private async replaceWorkingTab(
    projectId: string,
    tab: ProjectFileTab,
    nextPath: string,
    preview: boolean
  ): Promise<void> {
    const state = this.ensureState(projectId)
    const currentTabId = tab.id
    const nextTabId = `working:${nextPath}`
    const existingTab = state.tabs.find((candidate) => candidate.id === nextTabId)
    if (existingTab) {
      state.activeTabId = nextTabId
      this.remapOrOpenContextTab(projectId, currentTabId, nextTabId, nextPath, preview)
      if (state.sessions[nextPath]) void this.reconcileFile(projectId, nextPath)
      return
    }

    tab.id = nextTabId
    tab.path = nextPath
    tab.preview = preview
    tab.focusCharacter = undefined
    tab.focusLine = null
    tab.focusLineRequest += 1
    tab.error = null
    tab.checkpointDiff = null
    tab.loadingDiff = false
    const nextMime = mimeFromPath(nextPath)
    tab.view = documentViewFor(tab.view, nextPath, this.documentViewContext(projectId))
    state.activeTabId = nextTabId

    this.remapOrOpenContextTab(projectId, currentTabId, nextTabId, nextPath, preview)

    if (state.sessions[nextPath]) {
      void this.reconcileFile(projectId, nextPath)
      return
    }
    if (!this.loadsTextOnOpen(nextMime, tab.view)) return

    try {
      await this.loadCurrentFile(projectId, nextPath)
    } catch (error) {
      tab.error = errorMessage(error)
    }
  }

  /**
   * Asking for a file's source reads its text when nothing read it before.
   *
   * Only the rendered types with a text form get here: an SVG opens in the
   * preview view, whose blob the panel builds itself, so the editor's session
   * is read the moment the source view is asked for and never on a plain look.
   */
  private readTextForSourceView(projectId: string, tab: ProjectFileTab): void {
    if (tab.view !== 'source') return
    if (hasNoTextSource(mimeFromPath(tab.path))) return
    if (this.ensureState(projectId).sessions[tab.path]) return
    void this.ensureTextSession(projectId, tab.path)
  }

  /**
   * Read the text of a file that was opened in a rendered view and therefore
   * has no session yet, so its source can be shown when the reader asks for it.
   *
   * SVG is the one type this happens to: it opens in the preview view, so its
   * session is never read at open time, yet it is XML and stays editable. The
   * read is deferred to the source view so a reader who only wanted to look at
   * the icon never pays for a second read of the file.
   */
  async ensureTextSession(projectId: string, path: string): Promise<void> {
    const state = this.ensureState(projectId)
    if (state.sessions[path] || state.loadingPaths[path]) return
    try {
      await this.loadCurrentFile(projectId, path)
    } catch (error) {
      const tab = state.tabs.find((candidate) => candidate.path === path)
      if (tab) tab.error = errorMessage(error)
    }
  }

  /**
   * Whether opening a file has to read its text right now.
   *
   * Every type with a text form does, except a rendered view of an SVG: its
   * preview builds its own blob, and the editor reads the file when the reader
   * opens the source view, so looking at an icon never costs two reads of it.
   * A rendered type with no text form never loads a session at all.
   */
  private loadsTextOnOpen(mime: string, view: ProjectFileView): boolean {
    if (hasNoTextSource(mime)) return false
    if (isSvgMime(mime) && view === 'preview') return false
    return true
  }

  private async loadCurrentFile(projectId: string, path: string): Promise<void> {
    const state = this.ensureState(projectId)
    if (state.loadingPaths[path]) return
    state.loadingPaths[path] = true
    try {
      const source = await invoke(
        'projectFiles:read',
        projectId,
        path,
        this.scopeFor(projectId),
        this.threadArg(projectId)
      )
      if (!source) throw new Error('This file cannot be opened in the sidebar')
      state.sessions[path] = {
        source,
        draft: source.content,
        saving: false,
        error: null
      }
    } finally {
      delete state.loadingPaths[path]
    }
  }

  /** Repoint a sidebar tab at a different file tab, or create one when the
   *  workspace tab has no matching sidebar tab (its tab may have been closed).
   *  Prevents a single file click from silently failing to show a preview. */
  private remapOrOpenContextTab(
    projectId: string,
    previousTabId: string,
    nextTabId: string,
    nextPath: string,
    preview: boolean
  ): void {
    const remapped = contextSidebarState.remapProjectFile(
      projectId,
      previousTabId,
      nextTabId,
      nextPath,
      preview,
      true
    )
    if (remapped) return
    const threadId = contextSidebarState.threadIdForProject(projectId)
    if (threadId)
      contextSidebarState.openProjectFile(projectId, threadId, nextTabId, nextPath, preview)
  }

  /** Pin an open file tab (stop showing it as an italic preview), used when
   *  the user starts editing the file. */
  pinTab(projectId: string, tabId: string): void {
    const state = this.ensureState(projectId)
    const tab = state.tabs.find((candidate) => candidate.id === tabId)
    if (!tab || !tab.preview) return
    tab.preview = false
    contextSidebarState.pinProjectFile(projectId, tab.id)
  }

  /** Files with unsaved edits across every prepared project. */
  getUnsavedFiles(): CloseConfirmationFile[] {
    const files: CloseConfirmationFile[] = []
    for (const projectId of Object.keys(this.projects)) {
      const state = this.projects[projectId]
      for (const session of Object.values(state.sessions)) {
        if (session.draft !== session.source.content) {
          files.push({ projectId: state.projectId ?? projectId, path: session.source.path })
        }
      }
    }
    return files
  }

  /** Save every unsaved file across all projects. Returns false if any save
   *  failed (the caller should keep the app open). */
  async saveAllUnsaved(): Promise<boolean> {
    let saved = true
    for (const [key, state] of Object.entries(this.projects)) {
      const projectId = state.projectId ?? key
      for (const [path, session] of Object.entries(state.sessions)) {
        if (session.draft === session.source.content || session.saving) continue
        const submittedDraft = session.draft
        try {
          const ovenThreadId = state.ovenThreadId
          const ovenId = state.ovenId
          // The local branch calls the bridge directly, not `invoke`: a save
          // belongs to the checkout the editor was opened on, and re-routing it
          // by whichever thread is selected now would write the wrong file.
          const source =
            ovenThreadId && ovenId
              ? await invokeAtOvenRoot(
                  'projectFiles:save',
                  { threadId: ovenThreadId, ovenId },
                  projectId,
                  path,
                  submittedDraft,
                  session.source.revision
                )
              : await window.api.invoke(
                  'projectFiles:save',
                  projectId,
                  path,
                  submittedDraft,
                  session.source.revision,
                  workspaceState.activeScopeBucketIdFor(projectId),
                  state.mountThreadId ?? undefined
                )
          session.source = source
          if (session.draft === submittedDraft) session.draft = source.content
        } catch {
          session.error = 'The file could not be saved'
          saved = false
        }
      }
    }
    return saved
  }
}

export const projectFilesWorkspace = new ProjectFilesWorkspace()
