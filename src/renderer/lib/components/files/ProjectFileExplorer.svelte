<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte'
  import { SvelteSet } from 'svelte/reactivity'
  import { toast } from 'svelte-sonner'
  import { reportError } from '$lib/stores/app-errors.svelte'
  import type {
    CioCleanupMount,
    ProjectDirectorySize,
    ProjectFileEntry,
    ProjectFileInfo,
    ProjectFileTransferMode
  } from '$shared/types'
  import { cioScratchRelativePath } from '$shared/cio-cleanup'
  import { invoke } from '$lib/ipc.svelte'
  import { ovenRootThread } from '$lib/oven-root-target'
  import OvenSurfaceOverlay from '../shared/OvenSurfaceOverlay.svelte'
  import { workspaceState } from '$lib/stores/workspace.svelte'
  import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
  import { copyText, notifyClipboard } from '$lib/copy-text'
  import { projectFileCopyTags } from '$lib/project-file-copy-tags'
  import { openInBrowser } from '$lib/open-in-browser'
  import { clampFileExplorerWidth, fileExplorerStore } from '$lib/stores/file-explorer.svelte'
  import { projectFilesWorkspace, type ProjectFilesState } from '$lib/stores/project-files.svelte'
  import { lastTurnCheckpointIdForFile } from '$lib/stores/project-files-state'
  import { projectWorkState } from '$lib/stores/project-work.svelte'
  import { findNavState } from '$lib/stores/find-nav.svelte'
  import { selectedSearchText } from '$lib/selection-text'
  import { cioSearchVisibility, isCioScratchPath } from '$lib/stores/cio-search-visibility.svelte'
  import { cioCleanupStore } from '$lib/stores/cio-cleanup.svelte'
  import { projectEnvDock } from '$lib/stores/project-env-dock.svelte'
  import { projectSecretsPresence } from '$lib/stores/project-secrets.svelte'
  import { keymapState } from '$lib/keymap/keymap-state.svelte'
  import ProjectFileContextMenu from './ProjectFileContextMenu.svelte'
  import ProjectFileExplorerDialogs from './ProjectFileExplorerDialogs.svelte'
  import ProjectFileExplorerFilters from './ProjectFileExplorerFilters.svelte'
  import ProjectFileExplorerHeader from './ProjectFileExplorerHeader.svelte'
  import ProjectFileExplorerTreeRow from './ProjectFileExplorerTreeRow.svelte'
  import {
    buildTreeModel,
    collectAncestorDirectories,
    collectSearchResultDirectories,
    computeFilterMatchesByDirectory,
    computeVirtualTree,
    droppedFilePaths,
    parentDirectory,
    pasteDirectory,
    pastedFilePaths,
    selectionLabel,
    selectionPathsFor,
    TREE_ROW_HEIGHT,
    TREE_VERTICAL_PADDING,
    visibleEntries,
    type InlineEdit,
    type TreeRow
  } from './project-file-explorer-tree'

  interface Props {
    projectId: string
    projectName: string
    /** Label beside the root icon; empty when the root names itself with the
     *  icon alone (an assistant root). */
    projectLabel?: string
    /** Root icon image for the tree header (an assistant's own icon), or null for
     *  the generic mark. */
    projectIconUrl?: string | null
    /** True when the tree's root is an assistant, which draws the assistant default
     *  mark when the assistant has no icon of its own. */
    assistantRoot?: boolean
    /** Accent colour of the tree's root identity, or null for the default
     *  accent. */
    projectAccentColor?: string | null
    projectState: ProjectFilesState
    onWidthChange: (width: number, persist: boolean) => void
    selectedPath: string | null
    lastTurnPaths: string[]
    activeCheckpointId: string | null
    /** Paths changed by the active checkpoint tab, used to keep browsing in diff view. */
    activeCheckpointPaths?: string[]
    /** Latest completed checkpoint whose files the Last turn filter lists. */
    lastTurnCheckpointId?: string | null
    /**
     * Paths currently in a merge/rebase conflict. When non-empty, a "Conflicts"
     * filter button appears below "Last turn"; toggling it reveals only the
     * conflicted files so the user can resolve them one by one.
     */
    conflictPaths?: string[]
    /** Whether the Conflicts filter is active (shared with the git panel routing). */
    conflictsOnly?: boolean
    onToggleConflicts?: () => void
    onFileSelect?: (path: string, mode: 'normal' | 'preview') => void
  }

  let {
    projectId,
    projectName,
    projectLabel = projectName,
    projectIconUrl = null,
    assistantRoot = false,
    projectAccentColor = null,
    projectState,
    onWidthChange,
    selectedPath,
    lastTurnPaths,
    activeCheckpointId,
    activeCheckpointPaths = [],
    lastTurnCheckpointId = null,
    conflictPaths = [],
    conflictsOnly = false,
    onToggleConflicts,
    onFileSelect = undefined
  }: Props = $props()

  /**
   * The directory the Secrets action should edit.
   *
   * A selected folder is the group itself, which is what a monorepo needs: the user
   * clicks `packages/backend` and creates that package's secrets. A selected file
   * contributes its folder, and no selection means the project root.
   */
  function secretsGroupFor(path: string | null): string {
    if (!path) return ''
    const parent = parentDirectory(path)
    const entry = projectState.entriesByDirectory[parent]?.find(
      (candidate) => candidate.path === path
    )
    if (entry) return entry.kind === 'directory' ? path : parent
    return path in projectState.entriesByDirectory ? path : parent
  }

  // The path the user is on is the one the tree highlights: the row they clicked,
  // and only without one the open tab. Reading the tab alone sent a folder picked
  // in the tree (with no file open there) to the project root.
  const secretsTarget = $derived(secretsGroupFor(projectState.selectedPaths.at(-1) ?? selectedPath))
  /** Whether the path the Secrets button would edit already holds a key. */
  const secretsPresent = $derived(projectSecretsPresence.hasKeys(projectId, secretsTarget))
  // The manifest is read once per project and kept in step by the env panel itself,
  // so this read only answers the button the first time a tree is mounted.
  $effect(() => {
    void projectSecretsPresence.ensure(projectId)
  })

  let filterQuery = $state('')
  let filterOpen = $state(false)
  let revealedSearchPath = $state<string | null>(null)
  /** True while this tree reads a checkout that lives on an Oven. */
  let ovenTree = $derived(Boolean(ovenRootThread(projectId)))
  /** Why the Oven could not list this checkout, for the surface overlay. */
  let ovenError = $derived(ovenTree ? (projectState.directoryErrors[''] ?? null) : null)
  /** Backed by the per-project files store so sidebar tab remounts keep it. */
  let lastTurnOnly = $derived(projectState.lastTurnOnly)
  let autoFiltered = $state(false)
  let searchRequestId = 0
  /** Directories the user explicitly collapsed while a filter (search query or
   *  last-turn mode) is active. Filtered trees force-render matching folders
   *  regardless of expansion state, so a deliberate fold must be remembered
   *  here to actually hide the subtree again. Cleared whenever a new filter
   *  session starts (query change, filter close, last-turn toggle). */
  let collapsedOverrides = new SvelteSet<string>()
  /** Directories expanded by the current search, so closing the filter can
   *  revert them. Search expansions are transient view state: persisting them
   *  would leave huge subtrees (e.g. `.cio`) marked expanded across sessions. */
  let searchExpandedDirectories = new SvelteSet<string>()
  /** Paths the backend index search matched for the current query. The tree
   *  filter trusts these instead of re-implementing matching locally, so
   *  intention-based queries ("settings/", "settings/*") surface the files
   *  inside a matched directory rather than just an empty folder row. */
  let searchResultPaths = new SvelteSet<string>()
  /** The trimmed query the stored search results correspond to; empty when no
   *  fresh results are available and the local fallback filter applies. */
  let searchResultsQuery = ''
  let lastAppliedCheckpointId = $state<string | null>(null)
  let inlineEdit = $state<InlineEdit | null>(null)
  let operationPending = $state(false)
  /** Guards the browser preview action while a loopback server is starting. */
  let browserPreviewPending = $state(false)
  let deleteTarget = $state<{ paths: string[]; label: string } | null>(null)
  let info = $state<ProjectFileInfo | null>(null)
  /** What the open File info dialog's folder holds, measured while it is open.
   *  Null until the walk answers, or when it failed. */
  let infoDirectorySize = $state<ProjectDirectorySize | null>(null)
  let infoDirectorySizePending = $state(false)
  /** Bumped on every File info request, so a measurement that lands after the
   *  dialog was closed or reopened against another entry is dropped. */
  let infoRequest = 0
  let treeScroll = $state<HTMLDivElement | null>(null)
  let treeScrollTop = $state(0)
  let treeViewportHeight = $state(0)
  let filterInput = $state<HTMLInputElement | null>(null)
  let dropActive = $state(false)
  let dropTargetPath = $state<string | null>(null)
  let dropIndicator = $state<{ path: string; position: 'before' | 'after' } | null>(null)
  let dropFolder = $state<string | null>(null)
  let dropExpandTimer: ReturnType<typeof setTimeout> | undefined
  let dropHoverPath: string | null = null
  let treeBusy = $state(false)
  let resizing = $state(false)
  let stopResize: (() => void) | null = null
  /** When true, the next reveal scroll is suppressed. Set during a pointer
   *  interaction on the tree so a user clicking a row isn't yanked around;
   *  cleared on a macrotask so external reveals still auto-scroll. */
  let suppressRevealScroll = false
  /** Seed the consumed request once, at construction. A reveal the store still
   *  holds unfocused is explicit for this mount's first run, while an ordinary
   *  remount starts already settled so it does not first scroll to a stale
   *  revealed path and then snap to the active tab. The read is deliberately a
   *  one-off outside any reactive context, so acknowledging a reveal later
   *  cannot re-run the effect that acknowledges it. */
  function seedConsumedFocusRequest(): number {
    return projectState.pendingReveal ? -1 : projectState.focusRequest
  }

  /** The last `focusRequest` this tree acted on. A newer request is an explicit
   *  reveal from the store (`revealFile`/`revealDirectory`) and outranks the
   *  panel's own "follow the active tab" default. Not reactive: consuming a
   *  request must never re-run the effect that consumes it. */
  let consumedFocusRequest = seedConsumedFocusRequest()
  const lastTurnPathSet = $derived(new Set(lastTurnPaths))
  const conflictPathSet = $derived(new Set(conflictPaths))

  /** The scratch mount this tree browses: the project, its active scope bucket,
   *  and the conversation whose own workspace is mounted (when set). CIO
   *  Cleanup exclusions are keyed by exactly this triple. */
  let cioCleanupMount = $derived<CioCleanupMount>({
    projectId,
    scopeBucketId: workspaceState.activeScopeBucketIdFor(projectId),
    ...(projectState.mountThreadId ? { threadId: projectState.mountThreadId } : {})
  })

  /** Whether a row is protected from CIO Cleanup. An exclusion on any ancestor
   *  inside `.cio` covers the row, so a child of an excluded folder reads as
   *  excluded too. */
  function isRowCioCleanupExcluded(row: TreeRow): boolean {
    if (row.kind !== 'entry') return false
    const relativePath = cioScratchRelativePath(row.entry.path)
    if (!relativePath) return false
    return cioCleanupStore.exclusionFor(cioCleanupMount, relativePath) !== null
  }

  /** Exclude a `.cio` entry from the cleanup sweep, or include it again. */
  function toggleCioCleanupExclusion(entry: ProjectFileEntry): void {
    void cioCleanupStore.toggleExclusion({ ...cioCleanupMount, path: entry.path })
  }

  let searchResultDirectories = $derived(collectSearchResultDirectories(searchResultPaths))

  let treeFilterInput = $derived({
    entriesByDirectory: projectState.entriesByDirectory,
    expandedDirectories: projectState.expandedDirectories,
    directoryErrors: projectState.directoryErrors,
    inlineEdit,
    filterQuery,
    lastTurnOnly,
    conflictsOnly,
    lastTurnPathSet,
    conflictPathSet,
    filterOpen,
    includeCio: cioSearchVisibility.includeCio,
    searchResultPaths,
    searchResultsQuery,
    searchResultDirectories,
    collapsedOverrides
  })
  let filterMatchesByDirectory = $derived(computeFilterMatchesByDirectory(treeFilterInput))
  let treeModel = $derived(buildTreeModel(treeFilterInput, filterMatchesByDirectory))
  let treeRows = $derived(treeModel.rows)
  let topLevelVisibleEntries = $derived(
    visibleEntries('', treeFilterInput, filterMatchesByDirectory)
  )

  let visibleRows = $derived(treeModel.entries)
  let rowIndexByPath = $derived(treeModel.entryIndex)
  let treeRowIndexByPath = $derived(treeModel.rowIndex)
  let treeRowIndexByKey = $derived(treeModel.keyIndex)

  let virtualTree = $derived(computeVirtualTree(treeRows, treeScrollTop, treeViewportHeight))

  $effect(() => {
    const checkpointId = activeCheckpointId
    if (checkpointId && checkpointId !== lastAppliedCheckpointId) {
      lastAppliedCheckpointId = checkpointId
      if (fileExplorerStore.project(projectId).lastTurnAutoOverride) return
      projectFilesWorkspace.setLastTurnOnly(projectId, true)
      autoFiltered = true
    } else if (!checkpointId) {
      lastAppliedCheckpointId = null
      if (autoFiltered) {
        projectFilesWorkspace.setLastTurnOnly(projectId, false)
        autoFiltered = false
      }
      fileExplorerStore.update(projectId, { lastTurnAutoOverride: false })
    }
  })

  $effect(() => {
    const query = filterQuery.trim()
    const includeCio = cioSearchVisibility.includeCio
    const requestId = ++searchRequestId

    if (!query) {
      searchResultsQuery = ''
      searchResultPaths.clear()
      return
    }

    const timer = setTimeout(async () => {
      try {
        const results = (
          await invoke(
            'projectFiles:search',
            projectId,
            query,
            'all',
            workspaceState.activeScopeBucketIdFor(projectId),
            projectState.mountThreadId ?? undefined
          )
        ).filter((entry) => includeCio || !isCioScratchPath(entry.path))
        if (requestId !== searchRequestId) return

        searchResultsQuery = query
        searchResultPaths.clear()
        for (const result of results) searchResultPaths.add(result.path)

        const dirsToLoad = new SvelteSet<string>()
        for (const result of results) {
          const segments = result.path.split('/')
          for (let i = 1; i < segments.length; i++) {
            dirsToLoad.add(segments.slice(0, i).join('/'))
          }
        }

        const directories = [...dirsToLoad]
        for (const directory of directories) {
          if (!projectState.expandedDirectories[directory]) {
            searchExpandedDirectories.add(directory)
          }
        }

        // Expand + load every matching folder in one batch. Marking each
        // directory expanded and persisting the explorer snapshot per folder
        // serialized the whole snapshot to localStorage once per expansion and
        // froze the renderer on large trees. Search-driven expansions are
        // transient, so they do not pollute the persisted explorer state.
        await projectFilesWorkspace.expandAndLoadDirectories(projectId, directories, false)
      } catch {
        // search failed silently
      }
    }, 200)

    return () => clearTimeout(timer)
  })

  /** Re-scroll the currently active file into view after a filter toggle.
   *  The reveal effect only fires on focus-request/path/entry changes, so
   *  toggling "Last turn" or "Conflicts" would otherwise leave the viewport
   *  wherever it was, even though the active row stayed selected. */
  async function revealActivePathAfterFilterChange(): Promise<void> {
    const path = revealedSearchPath ?? selectedPath ?? projectState.revealedPath
    if (!path) return
    await tick()
    if (treeRowIndexByPath.has(path)) scrollTreePathIntoView(path)
  }

  function toggleLastTurnFilter(): void {
    const next = !lastTurnOnly
    projectFilesWorkspace.setLastTurnOnly(projectId, next)
    if (!next) {
      if (autoFiltered) fileExplorerStore.update(projectId, { lastTurnAutoOverride: true })
      autoFiltered = false
    }
    clearCollapsedOverrides()
    if (!next) void revealActivePathAfterFilterChange()
  }

  function toggleConflictsFilter(): void {
    onToggleConflicts?.()
    clearCollapsedOverrides()
    void revealActivePathAfterFilterChange()
  }

  function clearSearchExpansions(): void {
    if (searchExpandedDirectories.size === 0) return
    projectFilesWorkspace.collapseDirectories(projectId, [...searchExpandedDirectories])
    searchExpandedDirectories.clear()
  }

  function clearCollapsedOverrides(): void {
    if (collapsedOverrides.size > 0) collapsedOverrides.clear()
  }

  function handleResizeKeydown(event: KeyboardEvent): void {
    const delta = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0
    if (delta === 0) return
    event.preventDefault()
    onWidthChange(clampFileExplorerWidth(projectState.explorerWidth + delta), true)
  }

  function startResize(event: PointerEvent): void {
    event.preventDefault()
    event.stopPropagation()
    if (stopResize) return

    resizing = true
    const startX = event.clientX
    const startWidth = projectState.explorerWidth
    let nextWidth = startWidth

    const finish = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      stopResize = null
      resizing = false
      onWidthChange(nextWidth, true)
    }
    const onMove = (moveEvent: PointerEvent): void => {
      nextWidth = clampFileExplorerWidth(startWidth + startX - moveEvent.clientX)
      onWidthChange(nextWidth, false)
    }

    stopResize = finish
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }

  function handleFilterInput(event: Event): void {
    if (!(event.currentTarget instanceof HTMLInputElement)) return
    const nextQuery = event.currentTarget.value
    if (nextQuery === filterQuery) return
    searchRequestId += 1
    clearSearchExpansions()
    clearCollapsedOverrides()
    filterQuery = nextQuery
  }

  onDestroy(() => {
    stopResize?.()
    clearSearchExpansions()
  })

  onMount(() => {
    if (selectedPath) void projectFilesWorkspace.focusFileInExplorer(projectId, selectedPath)
    // The rows say whether CIO Cleanup leaves them alone, which is decided by the
    // project's own work folders, so they are read once per project as the tree
    // opens rather than on every row.
    void projectWorkState.ensureRoots(projectId)
  })

  async function openFilter(): Promise<void> {
    // A filter opened over a highlighted passage starts from it, the same way
    // every other search does.
    if (!filterOpen && !filterQuery.trim()) {
      const selected = selectedSearchText()
      if (selected) filterQuery = selected
    }
    filterOpen = true
    await tick()
    filterInput?.focus()
    filterInput?.select()
  }

  function closeFilter(clearReveal = true): void {
    searchRequestId += 1
    clearSearchExpansions()
    filterQuery = ''
    filterOpen = false
    clearCollapsedOverrides()
    if (clearReveal) revealedSearchPath = null
  }

  function canPaste(): boolean {
    return projectFilesWorkspace.clipboard !== null
  }

  /** Refresh the tree's listings whenever this explorer becomes visible.
   *
   *  The sidebar keeps a panel mounted and hides it with `display: none`, so
   *  returning to it does not remount this component. Visibility is what makes
   *  "the tree was opened" observable, and an intersection callback is the
   *  signal that reports it without polling. The refresh is background work: it
   *  never blocks the open and never replaces the listing on screen until a
   *  fresh read answers, so files created outside the app are already there
   *  instead of waiting for the Refresh button. */
  function attachOpenRefresh(node: HTMLElement): () => void {
    if (typeof IntersectionObserver === 'undefined') {
      projectFilesWorkspace.refreshOnOpen(projectId)
      return () => undefined
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        projectFilesWorkspace.refreshOnOpen(projectId)
      },
      { threshold: 0 }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }

  /** Track the scroll viewport without making every tree row reactive. */
  function attachTreeScroll(node: HTMLDivElement): () => void {
    treeScroll = node
    treeScrollTop = node.scrollTop
    treeViewportHeight = node.clientHeight
    const onScroll = (): void => {
      treeScrollTop = node.scrollTop
    }
    const resizeObserver = new ResizeObserver(() => {
      treeViewportHeight = node.clientHeight
    })
    node.addEventListener('scroll', onScroll, { passive: true })
    resizeObserver.observe(node)
    return () => {
      node.removeEventListener('scroll', onScroll)
      resizeObserver.disconnect()
      if (treeScroll === node) treeScroll = null
    }
  }

  function scrollTreeIndexIntoView(index: number): void {
    const scroll = treeScroll
    if (!scroll || index < 0) return
    const top = TREE_VERTICAL_PADDING + index * TREE_ROW_HEIGHT
    const bottom = top + TREE_ROW_HEIGHT
    const viewportTop = scroll.scrollTop
    const viewportBottom = viewportTop + scroll.clientHeight
    let nextTop = viewportTop
    if (top < viewportTop) nextTop = top
    else if (bottom > viewportBottom) nextTop = bottom - scroll.clientHeight
    if (nextTop === viewportTop) return
    scroll.scrollTop = nextTop
    treeScrollTop = nextTop
  }

  function scrollTreePathIntoView(path: string): void {
    const index = treeRowIndexByPath.get(path)
    if (index !== undefined) scrollTreeIndexIntoView(index)
  }

  function scrollTreeKeyIntoView(key: string): void {
    const index = treeRowIndexByKey.get(key)
    if (index !== undefined) scrollTreeIndexIntoView(index)
  }

  async function scrollRevealedTreePath(path: string, focusRequest: number): Promise<void> {
    await tick()
    if (projectState.focusRequest !== focusRequest) return
    scrollTreePathIntoView(path)
  }

  /** The active file tab this tree has already located. The first run starts
   *  settled: the mount locates the tab the panel opened on (see `onMount`).
   *  The read is deliberately a one-off outside any reactive context. */
  function seedLocatedTabPath(): string | null {
    return selectedPath
  }

  let locatedTabPath = seedLocatedTabPath()
  let treeNavigation = $state<{ path: string; tabPath: string | null } | null>(null)
  const treeNavigationPath = $derived(
    treeNavigation &&
      (selectedPath === treeNavigation.tabPath || selectedPath === treeNavigation.path)
      ? treeNavigation.path
      : null
  )

  /** Locate a file tab in the tree: load the folders above it, select its row,
   *  and let the reveal effect below scroll it into view. A file inside a folded
   *  subfolder is the whole point - it has no row to scroll to until those
   *  folders are open. */
  async function locateFileTab(path: string): Promise<void> {
    const ancestors = collectAncestorDirectories([path])
    // A locate is an explicit request to see this folder chain, so it releases
    // the folders the user folded by hand during a filter session: a search
    // override would keep hiding the row again the moment it is opened.
    for (const directory of ancestors) collapsedOverrides.delete(directory)
    // A search session owns the expansions it forces, so folders this locate
    // opens inside one are recorded as transient and the next filter change
    // folds them back instead of persisting the detour. Under the Last-turn and
    // Conflicts filters they stay ordinary tree state, exactly as a manual
    // expansion there does.
    const openedFolders = filterQuery.trim()
      ? ancestors.filter((directory) => !projectState.expandedDirectories[directory])
      : []
    await projectFilesWorkspace.focusFileInExplorer(projectId, path)
    for (const directory of openedFolders) searchExpandedDirectories.add(directory)
  }

  /** Bring the active file on screen in the tree. The tree header's target
   *  button and every file tab the user activates both land here. */
  function locateActiveFileTab(): void {
    if (!selectedPath) return
    void locateFileTab(selectedPath)
  }

  $effect(() => {
    const tabPath = selectedPath
    if (!tabPath) {
      locatedTabPath = null
      return
    }
    if (tabPath === locatedTabPath) return
    locatedTabPath = tabPath
    if (operationPending || tabPath === treeNavigationPath) return
    // Activating a file tab outranks a search result the tree was still
    // pointing at: the tree now follows the file the user is editing.
    if (revealedSearchPath && revealedSearchPath !== tabPath) revealedSearchPath = null
    // Already part of the tree: the reveal effect below scrolls its row in, and
    // a tab switch is no reason to reload the folders above it.
    if (treeRowIndexByPath.has(tabPath)) return
    void locateFileTab(tabPath)
  })

  $effect(() => {
    if (operationPending) return
    const focusRequest = projectState.focusRequest
    const revealedPath = projectState.revealedPath
    const searchPath = revealedSearchPath
    const tabPath = selectedPath
    // A `focusRequest` bump is a click asking for one specific path, so it must
    // land there even while another file tab is open. Preferring the active tab
    // made a folder reveal (a folder citation, a breadcrumb) scroll back to the
    // open file - or bail entirely on a parent directory that tab had never
    // loaded - which read as the tree refusing to reveal the path. Every other
    // run keeps following the active tab, which is what the tree does by
    // default.
    const explicitReveal = focusRequest !== consumedFocusRequest
    const path = explicitReveal
      ? (revealedPath ?? searchPath ?? tabPath)
      : (searchPath ?? treeNavigationPath ?? tabPath ?? revealedPath)
    if (!path || !projectState.entriesByDirectory[parentDirectory(path)]) return
    if (suppressRevealScroll) return
    // Consumed only once the reveal is actually scheduled: a suppressed scroll
    // or an ancestor that has not loaded yet must stay pending, so the request
    // still lands when the directory listing and the pointer turn settle.
    consumedFocusRequest = focusRequest
    projectFilesWorkspace.acknowledgeReveal(projectId, focusRequest)
    // Revealing a path updates the viewport, never keyboard ownership. Passive
    // refreshes and remounts must leave the composer or modal in control.
    // Direct row interaction and tree keyboard navigation own focus instead.
    void scrollRevealedTreePath(path, focusRequest)
  })

  /** Suppress the auto-reveal scroll for the rest of the current pointer
   *  interaction. The flag is cleared on a macrotask so it stays active through
   *  the whole click event-turn (pointerdown -> click -> effect microtask flush)
   *  while still letting external navigation (`revealFile`/`revealDirectory`,
   *  agent links, file-changes card) scroll the tree into view. */
  function suppressScrollForPointer(): void {
    suppressRevealScroll = true
    setTimeout(() => {
      suppressRevealScroll = false
    }, 0)
  }

  /** Toggle a directory row, tracking the collapse while a filter is active so
   *  folding during search actually hides the subtree (the filter's force-render
   *  would otherwise keep it visible). Only one of `expandedDirectories` and
   *  `collapsedOverrides` is true for a path at a time. */
  async function toggleDirectoryRow(entry: ProjectFileEntry): Promise<void> {
    const filterActive = Boolean(filterQuery.trim()) || lastTurnOnly
    const wasExpanded = Boolean(projectState.expandedDirectories[entry.path])
    if (!filterActive) {
      searchExpandedDirectories.delete(entry.path)
      collapsedOverrides.delete(entry.path)
    } else {
      // Once the user touches a search-expanded directory, it is no longer
      // owned by the search session. This preserves an explicit user expansion
      // when the filter closes and prevents a later cleanup from undoing it.
      searchExpandedDirectories.delete(entry.path)
      if (wasExpanded) {
        // Record the override before the store call so the chevron and subtree
        // change in the same render, rather than leaving a one-tick mismatch.
        collapsedOverrides.add(entry.path)
        const prefix = `${entry.path}/`
        const transientDescendants = [...searchExpandedDirectories].filter((path) =>
          path.startsWith(prefix)
        )
        if (transientDescendants.length > 0) {
          projectFilesWorkspace.collapseDirectories(projectId, transientDescendants, false)
          for (const path of transientDescendants) searchExpandedDirectories.delete(path)
        }
      } else {
        collapsedOverrides.delete(entry.path)
      }
    }
    await projectFilesWorkspace.toggleDirectory(projectId, entry.path)
  }

  async function selectEntry(
    entry: ProjectFileEntry,
    mode: 'normal' | 'preview' = 'preview'
  ): Promise<void> {
    treeNavigation = null
    suppressScrollForPointer()
    projectFilesWorkspace.setRevealedPath(projectId, entry.path)
    projectFilesWorkspace.setSelection(projectId, [entry.path])
    projectFilesWorkspace.setSelectionAnchor(projectId, entry.path)
    // Selecting a file result keeps the filter active so the user can preview
    // multiple matches. Folder rows in the filtered tree are ordinary tree
    // rows: clicking one must toggle it, or the user can never fold/unfold
    // folders while searching.
    const selectedFromSearch = filterOpen && Boolean(filterQuery.trim()) && entry.kind === 'file'
    if (selectedFromSearch) {
      revealedSearchPath = entry.path
    } else if (entry.kind === 'directory') {
      await toggleDirectoryRow(entry)
    }

    await previewEntry(entry, mode)
  }

  async function previewEntry(
    entry: ProjectFileEntry,
    mode: 'normal' | 'preview' = 'preview'
  ): Promise<void> {
    if (entry.kind === 'file') {
      if (onFileSelect) {
        onFileSelect(entry.path, mode)
      } else {
        const checkpointId =
          lastTurnCheckpointIdForFile({
            path: entry.path,
            lastTurnOnly,
            checkpointId: activeCheckpointId,
            checkpointPaths: activeCheckpointPaths
          }) ??
          lastTurnCheckpointIdForFile({
            path: entry.path,
            lastTurnOnly,
            checkpointId: lastTurnCheckpointId,
            checkpointPaths: lastTurnPaths
          })
        if (checkpointId) {
          await projectFilesWorkspace.openCheckpointFile(
            projectId,
            checkpointId,
            entry.path,
            'diff'
          )
        } else if (mode === 'normal') {
          await projectFilesWorkspace.openFile(projectId, entry.path)
        } else {
          await projectFilesWorkspace.openFilePreview(projectId, entry.path)
        }
      }
    }
  }

  function isRowActive(path: string): boolean {
    if (projectState.selectedPaths.length > 0) return projectState.selectedPaths.includes(path)
    if (treeNavigationPath !== null) return treeNavigationPath === path
    if (revealedSearchPath === path) return true
    if (selectedPath) return selectedPath === path
    return projectState.revealedPath === path
  }

  function extendSelectionTo(path: string): void {
    const anchor = projectState.selectionAnchor ?? projectState.selectedPaths.at(-1) ?? path
    const anchorIndex = rowIndexByPath.get(anchor)
    const targetIndex = rowIndexByPath.get(path)
    if (anchorIndex === undefined || targetIndex === undefined) {
      projectFilesWorkspace.setSelection(projectId, [path])
      projectFilesWorkspace.setSelectionAnchor(projectId, path)
      previewRangeEnd(path)
      return
    }
    const start = Math.min(anchorIndex, targetIndex)
    const end = Math.max(anchorIndex, targetIndex)
    projectFilesWorkspace.setSelection(projectId, [
      ...visibleRows
        .slice(start, end + 1)
        .map((entry) => entry.path)
        .filter((candidate) => candidate !== path),
      path
    ])
    previewRangeEnd(path)
  }

  function previewRangeEnd(path: string): void {
    treeNavigation = { path, tabPath: selectedPath }
    projectFilesWorkspace.setRevealedPath(projectId, path)
    const entry = visibleRows.find((candidate) => candidate.path === path)
    if (entry) void previewEntry(entry)
  }

  function handleRowClick(entry: ProjectFileEntry, event: MouseEvent): void {
    // A clicked row owns keyboard navigation, including on platforms where
    // clicking a button does not give it DOM focus.
    if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
    if (event.metaKey || event.ctrlKey) {
      projectFilesWorkspace.toggleSelection(projectId, entry.path)
      projectFilesWorkspace.setSelectionAnchor(projectId, entry.path)
      return
    }
    if (event.shiftKey) {
      extendSelectionTo(entry.path)
      return
    }
    void selectEntry(entry, 'preview')
  }

  function handleRowDoubleClick(entry: ProjectFileEntry, event: MouseEvent): void {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return
    if (entry.kind !== 'file') return
    void selectEntry(entry, 'normal')
  }

  function handleRowContextMenu(entry: ProjectFileEntry): void {
    if (!projectState.selectedPaths.includes(entry.path)) {
      projectFilesWorkspace.setSelection(projectId, [entry.path])
      projectFilesWorkspace.setSelectionAnchor(projectId, entry.path)
    }
  }

  function focusRow(path: string): void {
    scrollTreePathIntoView(path)
    void tick().then(() => {
      const row = [...(treeScroll?.querySelectorAll<HTMLElement>('[data-tree-path]') ?? [])].find(
        (element) => element.dataset.treePath === path
      )
      row?.focus()
    })
  }

  function selectKeyboardRow(entry: ProjectFileEntry): void {
    if (entry.kind === 'file') {
      void selectEntry(entry, 'preview')
    } else {
      // Moving onto a folder selects it without toggling its expansion.
      treeNavigation = null
      projectFilesWorkspace.setRevealedPath(projectId, entry.path)
      projectFilesWorkspace.setSelection(projectId, [entry.path])
      projectFilesWorkspace.setSelectionAnchor(projectId, entry.path)
    }
    focusRow(entry.path)
  }

  /** Directory a newly created file should land in, based on the focused row. */
  function createTargetDirectory(target: EventTarget | null): string {
    const row =
      target instanceof HTMLElement ? target.closest<HTMLElement>('[data-tree-path]') : null
    const path = row?.dataset.treePath
    if (!path) return activeDirectory()
    if (dropTargetIsDirectory(path)) return path
    return parentDirectory(path)
  }

  function handleTreeKeydown(event: KeyboardEvent): void {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
      return
    }
    const key = event.key
    if (keymapState.matches('files-delete', event)) {
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat || operationPending || deleteTarget) return
      const paths = [...projectState.selectedPaths]
      if (paths.length === 0) return
      deleteTarget = {
        paths,
        label: paths.length === 1 ? paths[0] : `${paths.length} items`
      }
      return
    }
    if (keymapState.matches('nav-new-thread', event)) {
      event.preventDefault()
      void startCreate(createTargetDirectory(event.target), 'untitled.txt')
      return
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'ArrowRight' && key !== 'ArrowLeft') {
      return
    }
    event.stopPropagation()
    if (visibleRows.length === 0) return

    let currentIndex = -1
    if (event.target instanceof HTMLElement) {
      const row = event.target.closest<HTMLElement>('[data-tree-path]')
      if (row?.dataset.treePath) currentIndex = rowIndexByPath.get(row.dataset.treePath) ?? -1
    }
    const lastSelected = projectState.selectedPaths.at(-1)
    if (currentIndex < 0 && lastSelected !== undefined) {
      currentIndex = rowIndexByPath.get(lastSelected) ?? -1
    }

    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault()
      const direction = key === 'ArrowDown' ? 1 : -1
      const nextIndex =
        currentIndex < 0
          ? direction === 1
            ? 0
            : visibleRows.length - 1
          : Math.min(visibleRows.length - 1, Math.max(0, currentIndex + direction))
      const entry = visibleRows[nextIndex]
      if (!entry) return
      if (event.shiftKey) {
        extendSelectionTo(entry.path)
        focusRow(entry.path)
      } else {
        selectKeyboardRow(entry)
      }
      return
    }

    const entry = visibleRows[currentIndex]
    if (!entry) return
    if (key === 'ArrowRight') {
      event.preventDefault()
      if (entry.kind === 'directory') {
        if (!projectState.expandedDirectories[entry.path]) {
          void toggleDirectoryRow(entry)
        } else {
          const child = visibleRows[currentIndex + 1]
          if (child && parentDirectory(child.path) === entry.path) {
            selectKeyboardRow(child)
          }
        }
      }
      return
    }
    if (key === 'ArrowLeft') {
      event.preventDefault()
      if (entry.kind === 'directory' && projectState.expandedDirectories[entry.path]) {
        void toggleDirectoryRow(entry)
      } else {
        const parent = parentDirectory(entry.path)
        const parentIndex = parent ? rowIndexByPath.get(parent) : undefined
        if (parentIndex !== undefined) {
          const parentEntry = visibleRows[parentIndex]
          selectKeyboardRow(parentEntry)
        }
      }
    }
  }

  function handleTreeContainerClick(event: MouseEvent): void {
    if (event.target === treeScroll) {
      projectFilesWorkspace.clearSelection(projectId)
    }
  }

  async function copyForPaste(paths: string[], mode: ProjectFileTransferMode): Promise<void> {
    const label = selectionLabel(paths)
    projectFilesWorkspace.setClipboard(projectId, paths, mode)
    const tags = projectFileCopyTags(paths)
    // The in-app clipboard is already set, so a failed OS write changes nothing
    // about the copy and stays quiet.
    const writeToOs = async (): Promise<void> => {
      // A cut writes tags only: the files are about to move, so handing the OS
      // paths that will no longer exist would be worse than the text. A remote
      // tree has no local files to hand out at all.
      if (mode === 'copy' && !ovenTree) {
        await projectFilesWorkspace.copyPathsToClipboard(projectId, paths, tags)
        return
      }
      await copyText(tags, null)
    }
    void writeToOs().catch(() => copyText(tags, null).catch(() => {}))
    notifyClipboard(mode === 'copy' ? `${label} copied` : `${label} ready to move`)
  }

  async function copyPaths(paths: string[]): Promise<void> {
    const label = paths.length === 1 ? 'Path' : `${paths.length} paths`
    try {
      const infos = await Promise.all(
        paths.map((path) => projectFilesWorkspace.fileInfo(projectId, path))
      )
      await copyText(infos.map((info) => info.absolutePath).join('\n'), `${label} copied`)
    } catch {
      toast.error(`The ${label.toLocaleLowerCase()} could not be copied`)
    }
  }

  /** Focus the row's inline editor input, which lives inside the virtualised
   *  tree, after the tree has re-rendered around the new edit row. */
  async function focusInlineInput(select: boolean): Promise<void> {
    await tick()
    const input = treeScroll?.querySelector<HTMLInputElement>('[data-inline-input]')
    if (!input) return
    input.focus()
    if (select) input.select()
  }

  async function startCreate(directory: string, value = ''): Promise<void> {
    if (directory) {
      projectFilesWorkspace.markDirectoryExpanded(projectId, directory)
      await projectFilesWorkspace.loadDirectory(projectId, directory)
    }
    inlineEdit = { kind: 'create', directory, value }
    await tick()
    scrollTreeKeyIntoView(`create:${directory}`)
    await focusInlineInput(true)
  }

  async function startCreateFolder(directory: string): Promise<void> {
    if (directory) {
      projectFilesWorkspace.markDirectoryExpanded(projectId, directory)
      await projectFilesWorkspace.loadDirectory(projectId, directory)
    }
    inlineEdit = { kind: 'create-directory', directory, value: '' }
    await tick()
    scrollTreeKeyIntoView(`create:${directory}`)
    await focusInlineInput(false)
  }

  async function startRename(entry: ProjectFileEntry): Promise<void> {
    inlineEdit = { kind: 'rename', entry, value: entry.name }
    await focusInlineInput(true)
  }

  async function commitInlineEdit(): Promise<void> {
    if (!inlineEdit || operationPending) return
    const edit = inlineEdit
    const name = edit.value.trim()
    if (!name) {
      inlineEdit = null
      return
    }
    if (edit.kind === 'rename' && name === edit.entry.name) {
      inlineEdit = null
      return
    }
    operationPending = true
    try {
      if (edit.kind === 'create') {
        await projectFilesWorkspace.createFile(projectId, edit.directory, name)
      } else if (edit.kind === 'create-directory') {
        await projectFilesWorkspace.createDirectory(projectId, edit.directory, name)
      } else {
        await projectFilesWorkspace.renameFile(projectId, edit.entry.path, name)
      }
      inlineEdit = null
    } catch (error) {
      reportError(error, 'The file operation failed')
      await focusInlineInput(false)
    } finally {
      operationPending = false
    }
  }

  function handleInlineKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      inlineEdit = null
    } else if (keymapState.matches('files-rename', event)) {
      event.preventDefault()
      void commitInlineEdit()
    }
  }

  async function pasteInto(directory: string): Promise<void> {
    try {
      await projectFilesWorkspace.pasteFile(projectId, directory)
      toast.success('Pasted')
    } catch (error) {
      reportError(error, 'The item could not be pasted')
    }
  }

  /** Import a set of absolute OS paths (dropped or clipboard-copied) into a directory. */
  async function importInto(directory: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return
    try {
      const entries = await projectFilesWorkspace.importExternalPaths(projectId, paths, directory)
      toast.success(
        entries.length === 1
          ? `Imported ${entries[0].name}`
          : `Imported ${entries.length} files or folders`
      )
    } catch (error) {
      reportError(error, 'The files could not be imported')
    }
  }

  async function dropInto(directory: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return
    try {
      const results = await projectFilesWorkspace.dropExternalPaths(projectId, paths, directory)
      toast.success(
        results.length === 1
          ? `Dropped ${results[0].entry.name}`
          : `Dropped ${results.length} items`
      )
    } catch (error) {
      reportError(error, 'The files could not be dropped')
    }
  }

  function handleFilePointerDown(entry: ProjectFileEntry, event: PointerEvent): void {
    suppressScrollForPointer()
    // Modified clicks must see the previous selection and range anchor.
    if (event.metaKey || event.ctrlKey || event.shiftKey) return
    const paths = selectionPathsFor(entry, projectState.selectedPaths)
    if (!projectState.selectedPaths.includes(entry.path)) {
      projectFilesWorkspace.setSelection(projectId, paths)
      projectFilesWorkspace.setSelectionAnchor(projectId, entry.path)
    }
  }

  function handleFileDragStart(entry: ProjectFileEntry, event: DragEvent): void {
    // A remote checkout has no local paths to hand the OS, and the tree already
    // offers no Finder hand-off there.
    if (ovenTree) return
    const paths = [...selectionPathsFor(entry, projectState.selectedPaths)].map(String)
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copyMove'
    event.preventDefault()
    try {
      projectFilesWorkspace.startFileDrag(projectId, paths)
    } catch (error) {
      reportError(error, 'Native dragging is unavailable')
    }
  }

  /** Whether any subfolder is currently expanded, driving the collapse/expand-all toggle. */
  let anyDirExpanded = $derived(
    Object.keys(projectState.expandedDirectories).some(
      (path) => path !== '' && projectState.expandedDirectories[path]
    )
  )

  async function toggleExpandAll(): Promise<void> {
    if (treeBusy) return
    treeBusy = true
    try {
      if (anyDirExpanded) {
        projectFilesWorkspace.collapseAllDirectories(projectId)
        searchExpandedDirectories.clear()
        // With a filter active the matching directories would force-render
        // again; remember them as collapsed so the whole tree actually folds.
        if (filterQuery.trim() || lastTurnOnly) {
          collapsedOverrides.clear()
          for (const directory of Object.keys(projectState.entriesByDirectory)) {
            if (directory) collapsedOverrides.add(directory)
          }
        }
      } else {
        collapsedOverrides.clear()
        await projectFilesWorkspace.expandAllDirectories(projectId)
      }
    } finally {
      treeBusy = false
    }
  }

  function activeDirectory(): string {
    const path = projectState.revealedPath ?? selectedPath
    if (!path) return ''
    return parentDirectory(path)
  }

  /** Paste either OS-copied files or the in-app clipboard into a directory. */
  function handlePaste(event: ClipboardEvent): void {
    if (inlineEdit || filterOpen) {
      const target = event.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return
    }
    const paths = pastedFilePaths(event.clipboardData)
    if (paths.length > 0) {
      event.preventDefault()
      void importInto(activeDirectory(), paths)
      return
    }
    // No OS file items: fall back to the in-app clipboard (copy/cut within or across projects).
    if (projectFilesWorkspace.clipboard) {
      event.preventDefault()
      void pasteInto(activeDirectory())
    }
  }

  function clearDropState(): void {
    if (dropExpandTimer) {
      clearTimeout(dropExpandTimer)
      dropExpandTimer = undefined
    }
    dropHoverPath = null
    dropActive = false
    dropTargetPath = null
    dropIndicator = null
    dropFolder = null
  }

  /** Cancel a pending auto-expand (e.g. the drag moved off the folder). */
  function cancelFolderExpand(): void {
    if (dropExpandTimer) {
      clearTimeout(dropExpandTimer)
      dropExpandTimer = undefined
    }
    dropHoverPath = null
  }

  /** Auto-expand a collapsed folder after the drag has hovered on it for ~1s, so
   *  the user can keep dragging into its subfolders. Deterministic: only expands
   *  on a sustained hover and is cancelled the moment the drag leaves the folder. */
  function scheduleFolderExpand(path: string): void {
    if (projectState.expandedDirectories[path]) return
    if (dropHoverPath === path) return
    dropHoverPath = path
    if (dropExpandTimer) clearTimeout(dropExpandTimer)
    dropExpandTimer = setTimeout(() => {
      dropExpandTimer = undefined
      if (dropHoverPath === path) {
        projectFilesWorkspace.markDirectoryExpanded(projectId, path)
        void projectFilesWorkspace.loadDirectory(projectId, path)
      }
    }, 1000)
  }

  function handleDragOver(event: DragEvent): void {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    dropActive = true
    const target = event.target
    if (target instanceof Element) {
      const row = target.closest<HTMLElement>('[data-tree-path]')
      const path = row?.dataset.treePath ?? null
      if (path && dropTargetIsDirectory(path)) {
        dropTargetPath = path
        dropFolder = path
        dropIndicator = { path, position: 'after' }
        scheduleFolderExpand(path)
      } else if (path) {
        cancelFolderExpand()
        dropTargetPath = parentDirectory(path)
        dropFolder = parentDirectory(path)
        if (row) {
          const rect = row.getBoundingClientRect()
          dropIndicator = {
            path,
            position: event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
          }
        } else {
          dropIndicator = { path, position: 'after' }
        }
      } else {
        cancelFolderExpand()
        dropTargetPath = activeDirectory()
        dropFolder = null
        dropIndicator = null
      }
    }
  }

  function handleDragLeave(event: DragEvent): void {
    if (
      event.currentTarget instanceof HTMLElement &&
      event.currentTarget.contains(event.relatedTarget as Node)
    ) {
      return
    }
    clearDropState()
  }

  function handleDrop(event: DragEvent): void {
    const paths = droppedFilePaths(event.dataTransfer?.files ?? null)
    const target = dropTargetPath
    clearDropState()
    if (paths.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const directory = target
      ? dropTargetIsDirectory(target)
        ? target
        : parentDirectory(target)
      : activeDirectory()
    void dropInto(directory, paths)
  }

  function dropTargetIsDirectory(path: string): boolean {
    const parent = parentDirectory(path)
    return (projectState.entriesByDirectory[parent] ?? []).some(
      (entry) => entry.path === path && entry.kind === 'directory'
    )
  }

  async function deleteSelected(): Promise<void> {
    if (!deleteTarget || operationPending) return
    operationPending = true
    const paths = [...deleteTarget.paths]
    const count = paths.length
    const deleted = (path: string): boolean =>
      paths.some((target) => path === target || path.startsWith(`${target}/`))
    const target = paths.find((path) => path === projectState.selectedPaths.at(-1)) ?? paths[0]
    const parent = parentDirectory(target)
    const siblings = visibleRows.filter((entry) => parentDirectory(entry.path) === parent)
    const index = siblings.findIndex((entry) => entry.path === target)
    const neighbor =
      siblings.slice(index + 1).find((entry) => !deleted(entry.path)) ??
      siblings
        .slice(0, index)
        .reverse()
        .find((entry) => !deleted(entry.path))
    let fallback = neighbor?.path ?? parent
    while (fallback && deleted(fallback)) fallback = parentDirectory(fallback)
    try {
      await projectFilesWorkspace.deletePaths(projectId, paths)
      revealedSearchPath = null
      treeNavigation = { path: fallback, tabPath: selectedPath }
      projectFilesWorkspace.setRevealedPath(projectId, fallback)
      projectFilesWorkspace.setSelection(projectId, fallback ? [fallback] : [])
      projectFilesWorkspace.setSelectionAnchor(projectId, fallback)
      if (neighbor) await previewEntry(neighbor)
      await tick()
      if (fallback) focusRow(fallback)
      deleteTarget = null
      toast.success(count === 1 ? 'Item moved to Trash' : `${count} items moved to Trash`)
    } catch (error) {
      reportError(error, 'The items could not be deleted')
    } finally {
      operationPending = false
    }
  }

  async function showInfo(entry: ProjectFileEntry): Promise<void> {
    const request = (infoRequest += 1)
    infoDirectorySize = null
    infoDirectorySizePending = false
    try {
      const next = await projectFilesWorkspace.fileInfo(projectId, entry.path)
      if (request !== infoRequest) return
      info = next
    } catch (error) {
      reportError(error, 'File information is unavailable')
      return
    }
    // A folder's bytes are a walk of its whole tree, so they are measured only
    // because this dialog is open, and the dialog says so while it waits.
    if (info?.kind !== 'directory') return
    infoDirectorySizePending = true
    try {
      const measured = await projectFilesWorkspace.directorySize(projectId, entry.path)
      if (request !== infoRequest) return
      infoDirectorySize = measured
    } catch (error) {
      reportError(error, 'The folder size could not be measured')
    } finally {
      if (request === infoRequest) infoDirectorySizePending = false
    }
  }

  async function revealInFileManager(entry: ProjectFileEntry): Promise<void> {
    try {
      const info = await projectFilesWorkspace.fileInfo(projectId, entry.path)
      const revealed = await invoke('shell:revealPath', info.absolutePath)
      if (!revealed) toast.error('The item could not be revealed in the file manager')
    } catch (error) {
      reportError(error, 'The item could not be revealed')
    }
  }

  /** Serve a directory (or the directory holding one HTML file) over a loopback
   *  origin and open it in a browser, so scripts, stylesheets, and relative and
   *  absolute asset URLs all resolve the way a static host serves them. */
  async function openEntryInBrowser(entry: ProjectFileEntry | null): Promise<void> {
    if (browserPreviewPending) return
    browserPreviewPending = true
    try {
      const session = await projectFilesWorkspace.openDirectoryPreview(projectId, entry?.path ?? '')
      await openInBrowser(session.url)
    } catch (error) {
      reportError(error, 'The directory could not be served for browser preview')
    } finally {
      browserPreviewPending = false
    }
  }

  /** Open a fresh terminal tab whose shell starts in the entry's folder (a
   *  file opens in the folder that contains it). */
  function openEntryInTerminal(entry: ProjectFileEntry | null): void {
    const threadId = contextSidebarState.threadIdForProject(projectId)
    if (!threadId) {
      toast.error('Open a thread to use its terminal')
      return
    }
    contextSidebarState.openTerminalAt(projectId, threadId, pasteDirectory(entry))
  }

  async function loadAncestorDirectories(paths: string[]): Promise<void> {
    for (const directory of collectAncestorDirectories(paths)) {
      await projectFilesWorkspace.loadDirectory(projectId, directory)
    }
  }

  $effect(() => {
    if (!lastTurnOnly) return
    void loadAncestorDirectories([...lastTurnPaths])
  })

  $effect(() => {
    if (!conflictsOnly || conflictPaths.length === 0) return
    void loadAncestorDirectories([...conflictPaths])
  })

  // `openFilter` reads the filter's own state, so an effect calling it would
  // re-run on every close and reopen the bar. Only a new trigger value opens it.
  let handledFilterTrigger = findNavState.focusFileTreeFilter
  $effect(() => {
    const trigger = findNavState.focusFileTreeFilter
    if (trigger === handledFilterTrigger) return
    handledFilterTrigger = trigger
    if (trigger > 0) void openFilter()
  })
</script>

<aside
  {@attach attachOpenRefresh}
  class="relative flex h-full min-h-0 min-w-44 shrink-0 flex-col border-l border-border bg-surface"
  style:width={`${projectState.explorerWidth}px`}
  aria-label="Project file explorer"
  data-region="file-tree"
  ondragover={handleDragOver}
  ondragleave={handleDragLeave}
  ondrop={handleDrop}
  onpaste={handlePaste}
>
  <ProjectFileExplorerHeader
    {projectName}
    {projectLabel}
    {projectIconUrl}
    {assistantRoot}
    {projectAccentColor}
    explorerWidth={projectState.explorerWidth}
    {resizing}
    {dropActive}
    {dropFolder}
    {anyDirExpanded}
    {treeBusy}
    {filterOpen}
    rootLoading={Boolean(projectState.loadingDirectories[''])}
    onStartResize={startResize}
    onResizeKeydown={handleResizeKeydown}
    canRevealActiveFile={Boolean(selectedPath)}
    onToggleExpandAll={() => void toggleExpandAll()}
    onToggleFilter={() => (filterOpen ? closeFilter() : void openFilter())}
    onRevealActiveFile={locateActiveFileTab}
    onRefresh={() => void projectFilesWorkspace.refresh(projectId, selectedPath ?? undefined)}
    {secretsTarget}
    hasSecrets={secretsPresent}
    onOpenSecrets={() =>
      projectEnvDock.open({
        projectId,
        projectName,
        iconUrl: projectIconUrl,
        color: projectAccentColor,
        group: secretsTarget
      })}
  />

  <ProjectFileExplorerFilters
    {filterOpen}
    {filterQuery}
    includeCio={cioSearchVisibility.includeCio}
    {lastTurnOnly}
    lastTurnCount={lastTurnPaths.length}
    lastTurnDisabled={lastTurnPaths.length === 0 && !lastTurnOnly}
    {conflictsOnly}
    conflictCount={conflictPaths.length}
    showConflicts={conflictPaths.length > 0 || conflictsOnly}
    onFilterInputElement={(element) => (filterInput = element)}
    onFilterInput={handleFilterInput}
    onCloseFilter={() => closeFilter()}
    onToggleCio={(checked) => cioSearchVisibility.setIncludeCio(checked)}
    onToggleLastTurn={toggleLastTurnFilter}
    onToggleConflicts={toggleConflictsFilter}
  />

  <ProjectFileContextMenu
    entry={null}
    selectedPaths={projectState.selectedPaths}
    canPaste={canPaste()}
    onCreateFile={() => void startCreate('')}
    onCreateFolder={() => void startCreateFolder('')}
    onCopy={() => undefined}
    onCopyPath={() => undefined}
    onCut={() => undefined}
    onPaste={() => void pasteInto('')}
    onRename={() => undefined}
    onDelete={() => undefined}
    onInfo={() => undefined}
    onReveal={() => undefined}
    onOpenInBrowser={() => void openEntryInBrowser(null)}
    onOpenInTerminal={() => openEntryInTerminal(null)}
    cioCleanupExcluded={false}
    onToggleCioCleanupExclusion={() => undefined}
    workRoots={projectWorkState.rootsFor(projectId)}
  >
    <OvenSurfaceOverlay
      active={ovenTree}
      loading={Boolean(projectState.loadingDirectories[''])}
      showingCached={projectState.listingFromCache}
      error={ovenError}
      title="Files could not be read from the Oven"
      loadingLabel="Reading files from the Oven…"
      onRetry={() => void projectFilesWorkspace.loadDirectory(projectId, '', true)}
    >
      <div
        {@attach attachTreeScroll}
        class="min-h-0 flex-1 overflow-auto py-1"
        role="tree"
        tabindex="0"
        onclick={handleTreeContainerClick}
        onkeydown={handleTreeKeydown}
        aria-label="Project files tree"
      >
        {#if projectState.directoryErrors[''] && !ovenTree}
          <div class="px-3 py-3">
            <p class="text-[0.6875rem] leading-relaxed text-danger">
              {projectState.directoryErrors['']}
            </p>
            <button
              type="button"
              class="mt-2 text-[0.6875rem] font-medium text-foreground hover:underline"
              onclick={() => void projectFilesWorkspace.loadDirectory(projectId, '', true)}
            >
              Try again
            </button>
          </div>
        {:else if (projectState.entriesByDirectory[''] ?? []).length === 0 && !inlineEdit}
          {#if ovenError}
            <!-- The Oven surface states the reason; an empty tree would be a lie. -->
          {:else}
            <p class="px-3 py-3 text-[0.6875rem] text-dimmed">This project directory is empty.</p>
          {/if}
        {:else if topLevelVisibleEntries.length === 0 && !inlineEdit}
          <p class="px-3 py-3 text-[0.6875rem] text-dimmed">
            {conflictsOnly
              ? 'No conflicted files match this filter.'
              : lastTurnOnly
                ? 'No changed files match this filter.'
                : 'No files match this filter.'}
          </p>
        {:else}
          <div class="relative w-full" style:height={`${virtualTree.total}px`}>
            {#each virtualTree.rows as virtualRow (virtualRow.row.key)}
              <div
                class="absolute inset-x-0 top-0 h-7"
                style:transform={`translateY(${virtualRow.offset}px)`}
              >
                <ProjectFileExplorerTreeRow
                  row={virtualRow.row}
                  {inlineEdit}
                  {operationPending}
                  {projectState}
                  {dropFolder}
                  {dropIndicator}
                  canPaste={canPaste()}
                  {isRowActive}
                  onCommitInline={() => void commitInlineEdit()}
                  onInlineKeydown={handleInlineKeydown}
                  onRetryLoad={(path) =>
                    void projectFilesWorkspace.loadDirectory(projectId, path, true)}
                  onCreateFile={(directory) => void startCreate(directory)}
                  onCreateFolder={(entry) =>
                    void startCreateFolder(
                      entry.kind === 'directory' ? entry.path : parentDirectory(entry.path)
                    )}
                  onCopy={(entry) =>
                    void copyForPaste(selectionPathsFor(entry, projectState.selectedPaths), 'copy')}
                  onCopyPath={(entry) =>
                    void copyPaths(selectionPathsFor(entry, projectState.selectedPaths))}
                  onCut={(entry) =>
                    void copyForPaste(selectionPathsFor(entry, projectState.selectedPaths), 'move')}
                  onPaste={(entry) => void pasteInto(pasteDirectory(entry))}
                  onRename={(entry) => void startRename(entry)}
                  onDelete={(entry) => {
                    const paths = selectionPathsFor(entry, projectState.selectedPaths)
                    deleteTarget = {
                      paths,
                      label: paths.length === 1 ? entry.name : `${paths.length} items`
                    }
                  }}
                  onInfo={(entry) => void showInfo(entry)}
                  onReveal={(entry) => void revealInFileManager(entry)}
                  canReveal={!ovenTree}
                  onOpenInBrowser={(entry) => void openEntryInBrowser(entry)}
                  onOpenInTerminal={openEntryInTerminal}
                  cioCleanupExcluded={isRowCioCleanupExcluded(virtualRow.row)}
                  onToggleCioCleanupExclusion={toggleCioCleanupExclusion}
                  workRoots={projectWorkState.rootsFor(projectId)}
                  onRowClick={handleRowClick}
                  onRowDoubleClick={handleRowDoubleClick}
                  onRowContextMenu={handleRowContextMenu}
                  onRowPointerDown={handleFilePointerDown}
                  onRowDragStart={handleFileDragStart}
                />
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </OvenSurfaceOverlay>
  </ProjectFileContextMenu>
</aside>

<ProjectFileExplorerDialogs
  {deleteTarget}
  {operationPending}
  onClearDeleteTarget={() => (deleteTarget = null)}
  onConfirmDelete={() => void deleteSelected()}
  {info}
  directorySize={infoDirectorySize}
  directorySizePending={infoDirectorySizePending}
  onClearInfo={() => {
    // Abandon any measurement still running for this entry: its answer belongs
    // to a dialog that no longer exists.
    infoRequest += 1
    info = null
  }}
/>
