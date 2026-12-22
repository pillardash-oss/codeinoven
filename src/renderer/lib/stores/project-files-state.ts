import type {
  ProjectFileEntry,
  ProjectFileTransferMode,
  ProjectTextFile,
  TurnCheckpointFileDiff
} from '$shared/types'
import { DEFAULT_SCOPE_BUCKET_ID } from '$shared/types'
import { ipcErrorMessage } from '$lib/ipc-errors'
import { posixDirname } from '$shared/paths'
import { fileExplorerStore, type MarkdownViewPreference } from '$lib/stores/file-explorer.svelte'
import {
  isAudioMime,
  isDocumentPreviewMime,
  isImageMime,
  isMarkdownPreviewPath,
  isPdfMime,
  isSvgMime,
  isVideoMime,
  mimeFromPath,
  supportsFilePreview
} from '$lib/mime'

export type ProjectFileView = 'diff' | 'preview' | 'source'

/**
 * Bring a live tab's view onto the canonical set.
 *
 * The annotated Markdown view was folded into `preview`: a tab that stayed
 * mounted across the change still carries `annotate`, and because none of the
 * rendered branches or the find gate know that name any more it fell through
 * to the source editor with find disabled. Older snapshots are read through
 * here too, so the stale name repairs itself instead of sticking on screen.
 */
export function normalizeProjectFileView(view: string | null | undefined): ProjectFileView {
  if (view === 'diff' || view === 'preview' || view === 'source') return view
  if (view === 'annotate') return 'preview'
  return 'source'
}

export interface ProjectFileSession {
  source: ProjectTextFile
  draft: string
  saving: boolean
  error: string | null
}

export interface ProjectFileTab {
  id: string
  path: string
  origin: 'checkpoint' | 'working'
  preview: boolean
  checkpointId: string | null
  threadId: string | null
  view: ProjectFileView
  checkpointDiff: TurnCheckpointFileDiff | null
  loadingDiff: boolean
  focusCharacter?: number
  focusLine: number | null
  focusLineRequest: number
  /** The caret and scroll position the editor last reported for this tab, so a
   *  remount (file-tab switch, view change, fullscreen hand-over) restores the
   *  line the reader was on instead of the top of the file. Offsets, not line
   *  numbers, so edits above the caret keep it pointing at the same text. */
  viewport: { anchor: number; head: number; scrollTop: number } | null
  /** The highest `focusLineRequest` nonce a mount already revealed. Handed to
   *  every mount so a stale one-shot reveal never re-centres a remounted
   *  editor on a line it already showed. */
  handledFocusLineRequest: number
  error: string | null
}

export interface ProjectFilesState {
  projectId?: string
  entriesByDirectory: Record<string, ProjectFileEntry[]>
  loadingDirectories: Record<string, boolean>
  directoryErrors: Record<string, string>
  expandedDirectories: Record<string, boolean>
  tabs: ProjectFileTab[]
  activeTabId: string | null
  /** Opt-in editor intelligence owned by this project tree, never an app setting. */
  ideModeEnabled: boolean
  explorerVisible: boolean
  explorerWidth: number
  revealedPath: string | null
  focusRequest: number
  /** Explicit reveal the tree has not focused yet: the path a click asked for
   *  and the focus request carrying it. Revealing a path opens the files
   *  sidebar, which can mount the tree *after* the reveal ran; a mount must not
   *  align itself to the active file tab and steal that reveal. Cleared by the
   *  explorer once the tree has focused the request. */
  pendingReveal: { path: string; request: number } | null
  fullscreenRequest: number
  fullscreenActive: boolean
  selectedPaths: string[]
  selectionAnchor: string | null
  loadingPaths: Record<string, boolean>
  sessions: Record<string, ProjectFileSession>
  /** Scope bucket the cached listings were read from. */
  activeScope: string
  /** Mount the entries currently held in `entriesByDirectory` were read for,
   *  or `null` while nothing is loaded. Used to tell a mounted file tree that
   *  it is still showing another scope's root after a thread switch. */
  listingMountKey: string | null
  /** Scope bucket that owned the cached listing, when it was a scope mount. */
  listingScopeBucketId: string | null
  /** Root identity captured when the cached listing was read from a scope. */
  listingScopeRootIdentity: string | null
  /** Whether the root listing on screen is the last-known read kept for this
   *  Oven, painted before the live read answers. The tree dims it and the
   *  surface overlay marks it stale, so a cached tree is never mistaken for the
   *  checkout's current contents. */
  listingFromCache: boolean
  /** Thread whose own workspace directory this project's file tree is mounted
   *  on: a chat's `chats-cwd/<threadId>` or an assistant task's
   *  `assistant-cwd/<assistantId ?? threadId>`; `null` for real projects and
   *  threadless views. */
  ovenId?: string
  ovenThreadId?: string
  mountThreadId: string | null
  /** Whether the "Last turn" filter is active in the file tree. Lives here
   *  (per project) instead of local component state so panel remounts from
   *  sidebar tab changes (e.g. previewing a file) do not reset it. */
  lastTurnOnly: boolean
  /** Monotonic reload tokens per path. Appended to `appfile://` preview URLs
   *  as a cache-busting `?v=` so previewable files without a text session
   *  (media, images, SVG, PDF, documents) can be re-read after the underlying
   *  file changed on disk instead of showing a stale version forever. */
  previewReloadTokens: Record<string, number>
  /** Paths whose disk content moved on after the session was read while the
   *  session still carries unsaved changes. The viewer shows a "Viewing an
   *  older version" alert for these instead of silently clobbering the draft. */
  staleFiles: Record<string, boolean>
}

export interface ProjectFileClipboard {
  projectId: string
  paths: string[]
  mode: ProjectFileTransferMode
  /** Scope bucket the copied paths are relative to. */
  scopeBucketId: string
}

export function createProjectFilesState(projectId: string): ProjectFilesState {
  const explorer = fileExplorerStore.project(projectId)
  return {
    projectId,
    entriesByDirectory: {},
    loadingDirectories: {},
    directoryErrors: {},
    // Start collapsed at the root. The persisted expansion set is NOT seeded
    // here so a large/poisoned snapshot can't render a huge tree on open; the
    // cheap first-open reveal (`restoreRevealedPath`) expands only the ancestor
    // chain of the last-viewed path. `revealedPath`/`selectedPaths` are kept so
    // that reveal can still land where the user left off.
    expandedDirectories: {},
    tabs: [],
    activeTabId: null,
    ideModeEnabled: false,
    explorerVisible: explorer.explorerVisible,
    explorerWidth: explorer.width,
    revealedPath: explorer.revealedPath,
    focusRequest: 0,
    pendingReveal: null,
    fullscreenRequest: 0,
    fullscreenActive: false,
    selectedPaths: [...explorer.selectedPaths],
    selectionAnchor: null,
    loadingPaths: {},
    sessions: {},
    activeScope: DEFAULT_SCOPE_BUCKET_ID,
    listingMountKey: null,
    listingScopeBucketId: null,
    listingScopeRootIdentity: null,
    listingFromCache: false,
    mountThreadId: null,
    lastTurnOnly: false,
    previewReloadTokens: {},
    staleFiles: {}
  }
}

/** Project-file errors always fall back to one message, so the store keeps its
 *  own arity while the IPC normalization itself lives in one shared helper. */
export function errorMessage(error: unknown): string {
  return ipcErrorMessage(error, 'Project files could not be loaded')
}

export function parentDirectory(path: string): string {
  return posixDirname(path)
}

/** Types the panel renders instead of opening the editor, so a file of one of
 *  them always opens in the preview view. SVG is listed here even though it is
 *  text: opening an icon means looking at the icon, and the source view stays
 *  one click away. */
export function isPreviewableBinary(mime: string): boolean {
  return isPdfMime(mime) || isImageMime(mime) || isDocumentPreviewMime(mime)
}

/** Types with no text to read at all, so no editor session is ever loaded for
 *  them. SVG is `image/svg+xml` yet plain XML: it previews by default but must
 *  keep a readable, editable source view, which is why it is excluded here. */
export function hasNoTextSource(mime: string): boolean {
  if (isSvgMime(mime)) return false
  return isPreviewableBinary(mime) || isVideoMime(mime) || isAudioMime(mime)
}

/**
 * What the open-view decision needs to know about the reader.
 */
export interface DocumentViewContext {
  /** The view the reader last chose for Markdown, or null while they never
   *  chose one. */
  markdownView: MarkdownViewPreference | null
}

/**
 * The view a Markdown document opens in.
 *
 * Markdown is read and marked up rather than typed, so it opens in its rendered
 * preview, where annotations work on any document that can carry them. The
 * reader's own choice wins from then on: choosing the source view for a document
 * keeps every later Markdown document in the source view.
 */
export function markdownOpenView(context: DocumentViewContext): ProjectFileView {
  if (context.markdownView === 'source') return 'source'
  return 'preview'
}

/**
 * The view a working tab shows after it is re-pointed at another file.
 *
 * A document view belongs to the file that renders it, so it follows only a file
 * that can render it: Markdown opens the way Markdown always opens, a preview of
 * a file that cannot render falls back to the editor's source view, and
 * `diff`/`source` are always kept. A file with no text
 * session (image, PDF, media, converted document) is always previewed, so a
 * swap never downgrades the file editor's own view.
 */
export function documentViewFor(
  current: ProjectFileView,
  nextPath: string,
  context: DocumentViewContext
): ProjectFileView {
  if (isMarkdownPreviewPath(nextPath)) return markdownOpenView(context)
  if (isPreviewableBinary(mimeFromPath(nextPath))) return 'preview'
  if (current === 'preview' && supportsFilePreview(nextPath)) return 'preview'
  return current
}

/**
 * The view a file opens in when the caller asks for no particular one.
 *
 * Markdown opens the way Markdown opens, and every other file opens as source,
 * which is what a text file wants and what the editor has always defaulted to.
 */
export function openDocumentView(nextPath: string, context: DocumentViewContext): ProjectFileView {
  if (isMarkdownPreviewPath(nextPath)) return markdownOpenView(context)
  return 'source'
}

/**
 * The view a newly opened file opens in.
 *
 * Opening a file is the one place a view follows the user rather than the file:
 * preview mode opens another previewable file as a preview, and Markdown always
 * opens the way Markdown opens. Every other combination opens as source, which
 * is what a text file wants.
 */
export function followingDocumentView(
  current: ProjectFileView | undefined,
  nextPath: string,
  context: DocumentViewContext
): ProjectFileView {
  if (isMarkdownPreviewPath(nextPath)) return markdownOpenView(context)
  if (current === 'preview' && supportsFilePreview(nextPath)) return 'preview'
  return 'source'
}

/**
 * The view a checkpoint file list keeps from the document already on screen.
 *
 * Walking a list of changed files must not make the reader re-pick a mode for
 * every file, yet a diff is what that list is for: Markdown keeps its rendered
 * view when it opens that way, a preview stays only on a file that renders, and
 * everything else returns `source` so the caller keeps its own diff default.
 */
export function stickyDocumentView(
  current: ProjectFileView | undefined,
  nextPath: string
): ProjectFileView {
  if (current === 'preview' && supportsFilePreview(nextPath)) return 'preview'
  return 'source'
}

/**
 * The checkpoint a last-turn filtered file should open against.
 *
 * The Last turn filter lists files changed by the thread's latest completed
 * checkpoint, so opening one of those files uses that checkpoint even when no
 * checkpoint tab is active yet. Without the filter, or for a path the
 * checkpoint did not change, the caller keeps its ordinary working-file open.
 */
export function lastTurnCheckpointIdForFile(input: {
  path: string
  lastTurnOnly: boolean
  checkpointId: string | null
  checkpointPaths: readonly string[]
}): string | null {
  if (!input.lastTurnOnly || !input.checkpointId) return null
  return input.checkpointPaths.includes(input.path) ? input.checkpointId : null
}

/** Unique top-level paths: nested entries whose ancestor is also present are
 *  dropped, longest paths first so deep deletes never run before their parent. */
export function orderDeletionPaths(paths: string[]): string[] {
  const unique = [...new Set(paths)]
  return unique
    .filter((path) => !unique.some((other) => other !== path && path.startsWith(`${other}/`)))
    .sort((a, b) => b.split('/').length - a.split('/').length)
}

/** Unique paths with any nested entry dropped, used before a multi-path paste. */
export function topLevelPaths(paths: string[]): string[] {
  const unique = [...new Set(paths)]
  return unique.filter(
    (path) => !unique.some((other) => other !== path && path.startsWith(`${other}/`))
  )
}

export function directoriesToRefresh(state: ProjectFilesState): string[] {
  return [
    '',
    ...Object.keys(state.expandedDirectories).filter(
      (directory) => state.expandedDirectories[directory]
    )
  ]
}

/** Whether a path is the given path or lives beneath it. */
export function isWithinPath(candidate: string, path: string): boolean {
  return candidate === path || candidate.startsWith(`${path}/`)
}

/**
 * Clear all explorer state for the given paths (files or folders) and their
 * subtrees: sessions, tabs, expansion, cache, reveal, and selection. Returns
 * the ids of the tabs that were closed so the caller can sync the context
 * sidebar and persist the explorer.
 */
export function removePathsInState(state: ProjectFilesState, paths: string[]): Set<string> {
  const isWithin = (candidate: string): boolean =>
    paths.some((path) => isWithinPath(candidate, path))
  for (const candidate of Object.keys(state.sessions)) {
    if (isWithin(candidate)) delete state.sessions[candidate]
  }
  const closingIds = new Set(state.tabs.filter((tab) => isWithin(tab.path)).map((tab) => tab.id))
  state.tabs = state.tabs.filter((tab) => !isWithin(tab.path))
  if (state.activeTabId && closingIds.has(state.activeTabId)) {
    state.activeTabId = state.tabs.at(-1)?.id ?? null
  }
  for (const candidate of Object.keys(state.expandedDirectories)) {
    if (isWithin(candidate)) delete state.expandedDirectories[candidate]
  }
  for (const candidate of Object.keys(state.entriesByDirectory)) {
    if (isWithin(candidate)) delete state.entriesByDirectory[candidate]
  }
  for (const candidate of Object.keys(state.directoryErrors)) {
    if (isWithin(candidate)) delete state.directoryErrors[candidate]
  }
  for (const candidate of Object.keys(state.previewReloadTokens)) {
    if (isWithin(candidate)) delete state.previewReloadTokens[candidate]
  }
  for (const candidate of Object.keys(state.staleFiles)) {
    if (isWithin(candidate)) delete state.staleFiles[candidate]
  }
  if (state.revealedPath && isWithin(state.revealedPath)) state.revealedPath = null
  if (state.pendingReveal && isWithin(state.pendingReveal.path)) state.pendingReveal = null
  state.selectedPaths = state.selectedPaths.filter((candidate) => !isWithin(candidate))
  return closingIds
}

/**
 * Rewrite tabs, sessions, and explorer subtree state when an entry (file or
 * directory) is renamed or moved. Everything under the old path is translated
 * to the new path, keeping open tabs and expansion state coherent. Returns the
 * old-to-new tab mapping so the caller can sync the context sidebar.
 */
export function remapPathInState(
  state: ProjectFilesState,
  previousPath: string,
  nextPath: string
): Map<string, { id: string; path: string }> {
  const isWithin = (candidate: string): boolean => isWithinPath(candidate, previousPath)
  const translate = (candidate: string): string =>
    candidate === previousPath ? nextPath : `${nextPath}${candidate.slice(previousPath.length)}`

  const sessions = Object.keys(state.sessions).filter(isWithin)
  for (const path of sessions) {
    const session = state.sessions[path]
    delete state.sessions[path]
    session.source = { ...session.source, path: translate(path) }
    state.sessions[translate(path)] = session
  }

  const remapped = new Map<string, { id: string; path: string }>()
  for (const tab of state.tabs.filter((candidate) => isWithin(candidate.path))) {
    const previousId = tab.id
    const nextTabPath = translate(tab.path)
    const nextId =
      tab.origin === 'working'
        ? `working:${nextTabPath}`
        : `checkpoint:${tab.threadId}:${tab.checkpointId}:${nextTabPath}`
    tab.id = nextId
    tab.path = nextTabPath
    if (state.activeTabId === previousId) state.activeTabId = nextId
    remapped.set(previousId, { id: nextId, path: nextTabPath })
  }

  for (const path of Object.keys(state.expandedDirectories).filter(isWithin)) {
    state.expandedDirectories[translate(path)] = state.expandedDirectories[path]
    delete state.expandedDirectories[path]
  }
  for (const path of Object.keys(state.entriesByDirectory).filter(isWithin)) {
    state.entriesByDirectory[translate(path)] = state.entriesByDirectory[path].map((entry) => ({
      ...entry,
      path: translate(entry.path)
    }))
    delete state.entriesByDirectory[path]
  }
  for (const path of Object.keys(state.directoryErrors).filter(isWithin)) {
    state.directoryErrors[translate(path)] = state.directoryErrors[path]
    delete state.directoryErrors[path]
  }
  for (const path of Object.keys(state.previewReloadTokens).filter(isWithin)) {
    state.previewReloadTokens[translate(path)] = state.previewReloadTokens[path]
    delete state.previewReloadTokens[path]
  }
  for (const path of Object.keys(state.staleFiles).filter(isWithin)) {
    state.staleFiles[translate(path)] = state.staleFiles[path]
    delete state.staleFiles[path]
  }
  if (state.revealedPath && isWithin(state.revealedPath)) {
    state.revealedPath = translate(state.revealedPath)
  }
  if (state.pendingReveal && isWithin(state.pendingReveal.path)) {
    state.pendingReveal = { ...state.pendingReveal, path: translate(state.pendingReveal.path) }
  }
  return remapped
}
