import type {
  PromptAssignmentTaskReference,
  PromptAttachment,
  PromptProjectReference
} from '$shared/types'
import { uuidv7 } from '$shared/id'
import { invoke } from '$lib/ipc.svelte'
import { parseModelKey } from '$lib/model-keys'
import type { ModelScope } from './thread-settings.svelte'
import { clearDraftLabelCookie, setDraftLabelCookie } from './draft-label'
import {
  COMMENT_COMMIT_DEBOUNCE_MS,
  commitDraftStateNow,
  flushAllDraftCommits,
  hasPendingDraftCommit,
  publishDraftActivity,
  publishRemoteDraftCleared,
  scheduleDraftCommit
} from './draft-activity.svelte'
import {
  MAX_DRAFT_LENGTH,
  MAX_RECOVERY_DRAFTS,
  browserRecoveryStorage,
  emptyRendererRecoverySnapshot,
  isRecoveryIdentifier,
  isSettingsView,
  loadRendererRecoveryState,
  parseComposerDraftEntry,
  persistRendererRecoveryState,
  recoveryDraftKey,
  removeRendererRecoveryState,
  type ComposerDraftEntry,
  type QueuedMessageEntryInput,
  type MainView,
  type QueuedMessageEntry,
  type QueuedResponseReference,
  type RecoveryStorage,
  type RendererRecoverySnapshot,
  type SelectedThreadReference,
  type StartAfterThreadReference
} from './renderer-recovery'
import { uniqueThreadContextReferences, type ThreadContextReference } from '$lib/thread-context'

export type {
  ComposerDraftEntry,
  MainView,
  QueuedMessageEntry,
  QueuedMessageEntryInput,
  RecoveryStorage,
  RendererRecoverySnapshot,
  SelectedThreadReference,
  StartAfterThreadReference,
  SettingsSection
} from './renderer-recovery'
export {
  isSettingsSection,
  isSettingsView,
  settingsSectionForView,
  settingsViewForSection
} from './renderer-recovery'
export {
  publishDraftActivity,
  flushAllDraftCommits,
  onRemoteDraftCleared
} from './draft-activity.svelte'

/** How long to wait after the last mutation before writing recovery state to
 *  storage. Long enough that bursts of mutations (draft typing, model toggles)
 *  collapse into a single write, short enough that state is durable on a quick
 *  navigation/quit (the flush-on-hide path writes immediately regardless). */
const PERSIST_DEBOUNCE_MS = 400

/**
 * Restart-safe renderer navigation and composer state.
 *
 * Mutations update in-memory state immediately and persist to storage on a
 * trailing debounce (with a flush on window hide/shutdown), tolerating
 * blocked/quota-limited storage. Consumers should restore IDs against
 * main-process data before selecting them.
 */
export class RendererRecoveryStore {
  activeView = $state<MainView>('projects')
  lastContentView = $state<'projects' | 'chats' | 'threads' | 'assistant'>('projects')
  lastViewBeforeSettings = $state<MainView>('projects')
  selectedProjectId = $state<string | null>(null)
  selectedThread = $state<SelectedThreadReference | null>(null)
  collapsedFolders = $state<string[]>([])
  favoriteModels = $state<string[]>([])
  recentModels = $state<string[]>([])
  chatFavoriteModels = $state<string[]>([])
  chatRecentModels = $state<string[]>([])
  assistantFavoriteModels = $state<string[]>([])
  assistantRecentModels = $state<string[]>([])
  auditModelKey = $state<string | undefined>(undefined)
  auditAccountId = $state<string | undefined>(undefined)
  private composerDrafts = $state<Record<string, ComposerDraftEntry>>({})
  private queuedMessages = $state<Record<string, QueuedMessageEntry[]>>({})

  /** Trailing debounce so rapid mutations (e.g. typing a draft) coalesce into
   *  one disk write instead of serializing the whole snapshot on every keystroke.
   *  In-memory state stays instant-reactive; only the localStorage write lags. */
  private persistTimer: ReturnType<typeof setTimeout> | undefined = undefined

  constructor(private readonly storage: RecoveryStorage | undefined = browserRecoveryStorage()) {
    const saved = loadRendererRecoveryState(this.storage)
    // A restart never reopens a settings page. Settings mounts its own pages
    // (and their update checks and daemon probes) only when the user navigates
    // there, so the app opens on the last content view instead.
    this.activeView = isSettingsView(saved.activeView)
      ? saved.lastViewBeforeSettings
      : saved.activeView
    this.lastContentView = saved.lastContentView
    this.lastViewBeforeSettings = saved.lastViewBeforeSettings
    this.selectedProjectId = saved.selectedProjectId
    this.selectedThread = saved.selectedThread
    this.collapsedFolders = saved.collapsedFolders
    this.favoriteModels = saved.favoriteModels
    this.recentModels = saved.recentModels
    this.chatFavoriteModels = saved.chatFavoriteModels
    this.chatRecentModels = saved.chatRecentModels
    this.assistantFavoriteModels = saved.assistantFavoriteModels
    this.assistantRecentModels = saved.assistantRecentModels
    this.auditModelKey = saved.auditModelKey
    this.auditAccountId = saved.auditAccountId
    this.composerDrafts = saved.composerDrafts
    this.queuedMessages = saved.queuedMessages

    // Flush any pending write when the page is hidden or torn down so a quit or
    // backgrounding never loses the latest recovery state — including any
    // pending DB draft commit.
    if (typeof window !== 'undefined') {
      const flush = (): void => this.flushPersist()
      window.addEventListener('pagehide', flush)
      window.addEventListener('beforeunload', flush)
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flush()
      })
    }
  }

  private entryFor(projectId: string, threadId: string): ComposerDraftEntry {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId))
      return {
        text: '',
        attachments: [],
        projectReferences: [],
        taskReferences: [],
        promptReferences: [],
        startAfterThreads: [],
        threadReferences: []
      }
    return (
      this.composerDrafts[recoveryDraftKey(projectId, threadId)] ?? {
        text: '',
        attachments: [],
        projectReferences: [],
        taskReferences: [],
        promptReferences: [],
        startAfterThreads: [],
        threadReferences: []
      }
    )
  }

  snapshot(): RendererRecoverySnapshot {
    return {
      version: 1,
      activeView: this.activeView,
      lastContentView: this.lastContentView,
      lastViewBeforeSettings: this.lastViewBeforeSettings,
      selectedProjectId: this.selectedProjectId,
      selectedThread: this.selectedThread ? { ...this.selectedThread } : null,
      composerDrafts: { ...this.composerDrafts },
      queuedMessages: { ...this.queuedMessages }, // shallow-copied; arrays shared read-only
      collapsedFolders: [...this.collapsedFolders],
      favoriteModels: [...this.favoriteModels],
      recentModels: [...this.recentModels],
      chatFavoriteModels: [...this.chatFavoriteModels],
      chatRecentModels: [...this.chatRecentModels],
      assistantFavoriteModels: [...this.assistantFavoriteModels],
      assistantRecentModels: [...this.assistantRecentModels],
      auditModelKey: this.auditModelKey,
      auditAccountId: this.auditAccountId
    }
  }

  toggleCollapsedFolder(projectId: string): void {
    const idx = this.collapsedFolders.indexOf(projectId)
    if (idx === -1) {
      this.collapsedFolders = [...this.collapsedFolders, projectId]
    } else {
      this.collapsedFolders = this.collapsedFolders.filter((id) => id !== projectId)
    }
    this.persist()
  }

  isFolderCollapsed(projectId: string): boolean {
    return this.collapsedFolders.includes(projectId)
  }

  setActiveView(view: MainView): void {
    this.activeView = view
    // Track the last content view so returning from Settings/Scope — even
    // across a restart made on a Settings page — lands back on the same view.
    // 'projects-scope' renders the same workspace page as 'projects' (just
    // with the scope sidebar focused), so it records as the projects view.
    if (
      view === 'projects' ||
      view === 'projects-scope' ||
      view === 'chats' ||
      view === 'threads' ||
      view === 'assistant'
    ) {
      this.lastContentView = view === 'projects-scope' ? 'projects' : view
    }
    // Remember the last non-settings view for the Settings back button.
    if (!isSettingsView(view)) {
      this.lastViewBeforeSettings = view
    }
    this.persist()
  }

  setSelectedProject(projectId: string | null): void {
    if (projectId !== null && !isRecoveryIdentifier(projectId)) return
    this.selectedProjectId = projectId
    if (this.selectedThread?.projectId !== projectId) this.selectedThread = null
    this.persist()
  }

  setSelectedThread(projectId: string, threadId: string): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return
    this.selectedProjectId = projectId
    this.selectedThread = { projectId, threadId }
    this.persist()
    // Main keeps its own copy so the next launch can warm this thread's row and
    // newest transcript page while the splash is still up, before the renderer
    // exists to ask for them. Best effort: the restore never depends on it.
    void invoke('app:rememberThread', projectId, threadId).catch(() => undefined)
  }

  clearSelectedThread(): void {
    this.selectedThread = null
    this.persist()
    void invoke('app:forgetThread').catch(() => undefined)
  }

  draftFor(projectId: string, threadId: string): string {
    return this.entryFor(projectId, threadId).text
  }

  /**
   * The stored composer entry for a thread, or null when it holds none.
   *
   * Unlike `entryFor`, this never mints an empty entry: the sidebar reads it
   * once per thread row to label a draft, and six fresh arrays per row was most
   * of that cost.
   */
  draftEntryFor(projectId: string, threadId: string): ComposerDraftEntry | null {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return null
    return this.composerDrafts[recoveryDraftKey(projectId, threadId)] ?? null
  }

  /** Latest composer draft serialized for the DB commit, or null when empty. */
  composerDraftJson(projectId: string, threadId: string): string | null {
    const entry = this.composerDrafts[recoveryDraftKey(projectId, threadId)]
    return entry ? JSON.stringify(entry) : null
  }

  /**
   * Seed a locally-missing composer draft from the DB commit (restart or a
   * second instance). A thread that already holds any local draft content
   * wins: local edits are always newer than the 10s-delayed DB snapshot.
   *
   * Annotations are the one exception, and the reason is that they cost a user
   * a deliberate selection and a written comment: a local draft that holds none
   * adopts the ones the shared slot holds, without touching its words. That is
   * how an annotation that only reached the database comes back to a composer
   * whose own mirror lost it, and it can never overwrite an annotation this
   * window already shows.
   */
  importDbDraft(projectId: string, threadId: string, rawDraftJson: string | null): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId) || !rawDraftJson) {
      return
    }
    const key = recoveryDraftKey(projectId, threadId)
    let parsed: unknown
    try {
      parsed = JSON.parse(rawDraftJson)
    } catch {
      return
    }
    const entry = parseComposerDraftEntry(parsed)
    if (!entry) return
    const existing = this.composerDrafts[key]
    if (existing) {
      if (existing.promptReferences.length > 0 || entry.promptReferences.length === 0) return
      this.composerDrafts = {
        ...this.composerDrafts,
        [key]: { ...existing, promptReferences: entry.promptReferences }
      }
      this.persist()
      publishDraftActivity(projectId, threadId, this.hasDraftContent(projectId, threadId))
      return
    }
    this.composerDrafts = { ...this.composerDrafts, [key]: entry }
    setDraftLabelCookie(threadId, entry.text)
    this.persist()
    publishDraftActivity(projectId, threadId, this.hasDraftContent(projectId, threadId))
  }

  /**
   * Clear this thread's composer slot because a turn started on it.
   *
   * The moment a message is sent the draft is no longer pending anything: it is
   * what the turn is carrying. So the slot is emptied everywhere in the same
   * breath — this window's draft (words and annotations), its label cookie, and
   * the shared row every other window and instance reads. A window that restored
   * a draft after this point would be restoring a message that has already been
   * sent, which is exactly the ghost this prevents.
   *
   * Committed rather than debounced: the shared row is cleared for every
   * instance, and a clear that waits ten seconds is a window for another window
   * to re-create it.
   */
  clearSentDraft(projectId: string, threadId: string): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return
    const key = recoveryDraftKey(projectId, threadId)
    if (key in this.composerDrafts) {
      const next = { ...this.composerDrafts }
      delete next[key]
      this.composerDrafts = next
      this.persist()
    }
    clearDraftLabelCookie(threadId)
    commitDraftStateNow(projectId, threadId, false, null)
  }

  /**
   * Settle this window's stored draft against the row the database actually
   * holds for the thread.
   *
   * The shared row is the truth on whether a draft still exists: a row that
   * carries one seeds or refreshes this window's copy, and a row that carries
   * none means the draft was sent or cleared somewhere, so this window drops its
   * copy and its label instead of restoring words nobody is waiting for. A commit
   * this window still owes the row is the one exception, because it is about to
   * put those words there.
   *
   * A failed read never settles anything: "could not ask" is not "no draft".
   */
  reconcileDraftWithSlot(projectId: string, threadId: string, rawDraftJson: string | null): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return
    if (rawDraftJson !== null) {
      this.importDbDraft(projectId, threadId, rawDraftJson)
      return
    }
    if (hasPendingDraftCommit(projectId, threadId)) return
    const key = recoveryDraftKey(projectId, threadId)
    if (!(key in this.composerDrafts)) {
      clearDraftLabelCookie(threadId)
      return
    }
    const next = { ...this.composerDrafts }
    delete next[key]
    this.composerDrafts = next
    clearDraftLabelCookie(threadId)
    this.persist()
  }

  /**
   * Write this thread's draft to the shared slot now instead of on the debounce.
   *
   * Used for a discrete, deliberate edit (an annotation and its comment): the
   * ten-second window before a debounced commit is exactly the window a refresh,
   * a navigation or another instance's clear turns into a lost annotation.
   */
  commitDraftNow(projectId: string, threadId: string): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return
    const entry = this.composerDrafts[recoveryDraftKey(projectId, threadId)]
    if (!entry) {
      commitDraftStateNow(projectId, threadId, false, null)
      return
    }
    commitDraftStateNow(projectId, threadId, true, JSON.stringify(entry))
  }

  /**
   * Apply the draft slot the database now holds for one thread.
   *
   * A thread has one draft, shared by every window and instance looking at it,
   * so both directions of a commit travel this way: content seeds a window that
   * holds nothing yet, and a clear drops the mirror a window keeps. Without the
   * clear, sending a message in one window left every sibling showing the words
   * it had just sent as a draft, indefinitely, because nothing else ever revisits
   * a draft that is already on screen.
   *
   * A commit still waiting out this window's debounce is the single exception:
   * those words were typed after the snapshot being applied, so they win and
   * their own commit re-asserts them.
   */
  applyCommittedDraft(projectId: string, threadId: string, rawDraftJson: string | null): void {
    if (rawDraftJson !== null) {
      this.importDbDraft(projectId, threadId, rawDraftJson)
      return
    }
    this.dropCommittedAwayDraft(projectId, threadId)
  }

  /**
   * Drop a thread's local draft because the database's slot no longer holds
   * one.
   *
   * Deliberately not routed through `setDraft`/`clearDraft`: those commit, and
   * a commit here would bounce this clear straight back at the window that made
   * it. The label cookie is dropped with the draft because the sidebar reads it
   * for the placeholder title, and surfaces holding the words in a live editor
   * are told separately, since only they know how to empty themselves.
   */
  private dropCommittedAwayDraft(projectId: string, threadId: string): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return
    if (hasPendingDraftCommit(projectId, threadId)) return
    const key = recoveryDraftKey(projectId, threadId)
    if (!this.composerDrafts[key]) {
      // The store holds nothing, but a cookie written before a restart might:
      // a clear must not leave the old label standing behind it.
      clearDraftLabelCookie(threadId)
      return
    }
    const next = { ...this.composerDrafts }
    delete next[key]
    this.composerDrafts = next
    clearDraftLabelCookie(threadId)
    this.persist()
    publishRemoteDraftCleared(projectId, threadId)
  }

  /**
   * Drop the drafts of threads that no longer exist, in one state write.
   *
   * A draft whose thread row is gone has no composer left to open onto, so it
   * can only ever be dead weight: the workspace's draft rescue asked the
   * database about it again on every pass, one round trip at a time, and got
   * the same nothing back. Keeping them was unbounded, and a store that had
   * accumulated fifty of them paid fifty round trips to learn nothing. Forgetting
   * them is what makes that pass finish empty.
   *
   * No `thread:setDraftState` commit is issued: the thread row this draft would
   * be written onto does not exist, so there is nothing on the main side to
   * update. The label cookie is cleared because the sidebar's placeholder reads
   * it, and a draft that can never be shown must not label anything.
   */
  forgetDraftRefs(refs: ReadonlyArray<{ projectId: string; threadId: string }>): void {
    if (refs.length === 0) return
    const next = { ...this.composerDrafts }
    const forgotten: string[] = []
    for (const ref of refs) {
      const key = recoveryDraftKey(ref.projectId, ref.threadId)
      if (!(key in next)) continue
      delete next[key]
      forgotten.push(ref.threadId)
    }
    if (forgotten.length === 0) return
    this.composerDrafts = next
    for (const threadId of forgotten) clearDraftLabelCookie(threadId)
    this.persist()
  }

  /** Every thread whose composer holds unsent content, as (projectId, threadId)
   *  refs. Drafts persist only in renderer storage, never the DB, so main's
   *  SQL hydration cannot include them — the workspace uses this list to fetch
   *  draft threads that fall outside the bounded first-paint slice. */
  listDraftThreadRefs(): Array<{ projectId: string; threadId: string }> {
    const refs: Array<{ projectId: string; threadId: string }> = []
    for (const key of Object.keys(this.composerDrafts)) {
      try {
        const parsed: unknown = JSON.parse(key)
        if (!Array.isArray(parsed) || parsed.length !== 2) continue
        const [projectId, threadId] = parsed
        if (
          typeof projectId === 'string' &&
          typeof threadId === 'string' &&
          isRecoveryIdentifier(projectId) &&
          isRecoveryIdentifier(threadId)
        ) {
          refs.push({ projectId, threadId })
        }
      } catch {
        // Corrupt key — skip it, the draft is unusable anyway.
      }
    }
    return refs
  }

  /** Whether the thread has any unsent composer content (text, attachments, or references). */
  hasDraftContent(projectId: string, threadId: string): boolean {
    if (this.hasTypedContent(projectId, threadId)) return true
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return false
    // One key and one lookup for the queue: a question about whether it holds
    // anything must not allocate an entry to answer, because the callers ask it
    // once per thread in the sidebar.
    const queue = this.queuedMessages[recoveryDraftKey(projectId, threadId)]
    return queue !== undefined && queue.length > 0
  }

  /**
   * Whether the composer holds something the user has typed but not sent.
   *
   * This is `hasDraftContent` minus everything already sent. The distinction is
   * the whole reason the row can report two statuses: a queued message is a
   * finished action waiting its turn, while text in the composer is the user
   * still working. A row that folded both together could not tell "waiting to
   * send" from "typing now", so it could not say which of the two happened
   * last.
   *
   * Reads the stored entry directly rather than through `entryFor`, which mints
   * an empty draft (six arrays) for a thread that has none: this runs per thread
   * on every sidebar draft check, and the garbage it made was most of the cost.
   */
  hasTypedContent(projectId: string, threadId: string): boolean {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return false
    const entry = this.composerDrafts[recoveryDraftKey(projectId, threadId)]
    if (entry === undefined) return false
    return (
      entry.text.length > 0 ||
      entry.attachments.length > 0 ||
      entry.projectReferences.length > 0 ||
      entry.taskReferences.length > 0 ||
      entry.promptReferences.length > 0 ||
      entry.startAfterThreads.length > 0 ||
      entry.threadReferences.length > 0
    )
  }

  attachmentsFor(projectId: string, threadId: string): PromptAttachment[] {
    return this.entryFor(projectId, threadId).attachments
  }

  projectReferencesFor(projectId: string, threadId: string): PromptProjectReference[] {
    return this.entryFor(projectId, threadId).projectReferences
  }

  taskReferencesFor(projectId: string, threadId: string): PromptAssignmentTaskReference[] {
    return this.entryFor(projectId, threadId).taskReferences
  }

  startAfterThreadsFor(projectId: string, threadId: string): StartAfterThreadReference[] {
    return this.entryFor(projectId, threadId).startAfterThreads
  }

  /**
   * Whether the thread carries an unsent message that is scheduled to start
   * only once other thread(s) reach a terminal state — a queued message whose
   * start-after dependency list is non-empty. This is what separates a real
   * "scheduled/pending" thread (empty composer, agent will start later) from a
   * plain draft being typed.
   */
  hasStartAfterPending(projectId: string, threadId: string): boolean {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return false
    const queue = this.queuedMessages[recoveryDraftKey(projectId, threadId)]
    return (queue ?? []).some((message) => message.startAfterThreads.length > 0)
  }

  setDraft(
    projectId: string,
    threadId: string,
    draft: string,
    attachments?: PromptAttachment[],
    projectReferences?: PromptProjectReference[],
    taskReferences?: PromptAssignmentTaskReference[],
    promptReferences?: QueuedResponseReference[],
    typingComment = false
  ): void {
    if (
      !isRecoveryIdentifier(projectId) ||
      !isRecoveryIdentifier(threadId) ||
      typeof draft !== 'string' ||
      draft.length > MAX_DRAFT_LENGTH
    ) {
      return
    }

    const key = recoveryDraftKey(projectId, threadId)
    const current = this.composerDrafts[key] ?? {
      text: '',
      attachments: [],
      projectReferences: [],
      taskReferences: [],
      promptReferences: [],
      startAfterThreads: [],
      threadReferences: []
    }
    const nextAttachments = attachments ?? current.attachments
    const nextProjectReferences = projectReferences ?? current.projectReferences
    const nextTaskReferences = taskReferences ?? current.taskReferences
    const nextPromptReferences = promptReferences ?? current.promptReferences
    // Text arrives one keystroke at a time and waits out the debounce; anything
    // else (a file added or removed, a tag, an annotation, clearing the
    // composer) is a finished action on the slot, so it commits at once and no
    // refresh, other window or instance can read a draft state that has moved.
    // A comment still being typed is text too, so it waits out its own pause.
    const deliberate =
      !typingComment &&
      (attachments !== undefined ||
        projectReferences !== undefined ||
        taskReferences !== undefined ||
        promptReferences !== undefined)
    // No-op writes must not reassign state — callers may run inside effects.
    if (
      current.text === draft &&
      current.attachments === nextAttachments &&
      current.projectReferences === nextProjectReferences &&
      current.taskReferences === nextTaskReferences &&
      current.promptReferences === nextPromptReferences
    )
      return

    // Write the one entry this draft owns instead of replacing the whole record.
    // Replacing it woke every reader that looks inside `composerDrafts` for any
    // thread — the sidebar's draft scan, every mounted row, and the composer of
    // every open thread — on every keystroke. Adding or removing a key still
    // bumps the record's own version, so `Object.keys` readers such as
    // `listDraftThreadRefs` keep seeing it, while typing in a draft that is
    // already stored now only wakes that thread's readers.
    const emptied =
      draft.length === 0 &&
      nextAttachments.length === 0 &&
      nextProjectReferences.length === 0 &&
      nextTaskReferences.length === 0 &&
      nextPromptReferences.length === 0 &&
      current.startAfterThreads.length === 0 &&
      current.threadReferences.length === 0
    if (emptied) {
      delete this.composerDrafts[key]
    } else {
      if (
        !(key in this.composerDrafts) &&
        Object.keys(this.composerDrafts).length >= MAX_RECOVERY_DRAFTS
      ) {
        const oldestKey = Object.keys(this.composerDrafts)[0]
        if (oldestKey) delete this.composerDrafts[oldestKey]
      }
      this.composerDrafts[key] = {
        text: draft,
        attachments: nextAttachments,
        projectReferences: nextProjectReferences,
        taskReferences: nextTaskReferences,
        promptReferences: nextPromptReferences,
        startAfterThreads: current.startAfterThreads,
        threadReferences: current.threadReferences
      }
    }
    // Mirror the draft-derived label into its 24h cookie so the sidebar/header
    // can show what the user is typing instead of the "New Thread" placeholder.
    // That write coalesces a burst inside its own module, so typing is one write.
    setDraftLabelCookie(threadId, draft)
    this.persist()
    publishDraftActivity(projectId, threadId, this.hasDraftContent(projectId, threadId))
    // Persist to the DB: an emptied draft flushes immediately so a sent or
    // cleared composer never leaves a stale draft behind; a non-empty draft
    // commits 10s after the last edit (debounced), unless the edit was a
    // deliberate one, which commits now.
    if (!emptied) {
      if (deliberate) {
        const entry = this.composerDrafts[key]
        commitDraftStateNow(projectId, threadId, true, entry ? JSON.stringify(entry) : null)
      } else {
        // Serialize when the commit actually fires. Stringifying the entry (its
        // text plus every attached reference's full element descriptor) on the
        // keystroke was pure per-key cost, and resolving it late also means the
        // commit carries the newest state rather than the keystroke that armed it.
        const delay = typingComment ? COMMENT_COMMIT_DEBOUNCE_MS : undefined
        scheduleDraftCommit(
          projectId,
          threadId,
          true,
          () => {
            const entry = this.composerDrafts[key]
            return entry ? JSON.stringify(entry) : null
          },
          delay
        )
      }
    } else {
      commitDraftStateNow(projectId, threadId, false, null)
    }
  }

  clearDraft(projectId: string, threadId: string): void {
    this.clearStartAfterThreads(projectId, threadId)
    this.setDraft(projectId, threadId, '', [], [], [], [])
    this.setThreadReferences(projectId, threadId, [])
  }

  /** Persist the source threads the next message waits for before it starts. */
  setStartAfterThreads(
    projectId: string,
    threadId: string,
    references: StartAfterThreadReference[]
  ): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return

    const unique = references.filter(
      (reference, index) =>
        isRecoveryIdentifier(reference.id) &&
        reference.title.length > 0 &&
        references.findIndex((existing) => existing.id === reference.id) === index
    )
    if (unique.length !== references.length) return

    const key = recoveryDraftKey(projectId, threadId)
    const current = this.entryFor(projectId, threadId)
    if (current.startAfterThreads.length === unique.length) {
      const same =
        current.startAfterThreads.length === unique.length &&
        current.startAfterThreads.every(
          (reference, index) =>
            reference.id === unique[index]?.id && reference.title === unique[index]?.title
        )
      if (same) return
    }
    const next = { ...this.composerDrafts }
    if (unique.length === 0) {
      if (!(key in next)) return
      if (
        current.text.length === 0 &&
        current.attachments.length === 0 &&
        current.projectReferences.length === 0 &&
        current.taskReferences.length === 0 &&
        current.promptReferences.length === 0 &&
        current.threadReferences.length === 0
      ) {
        delete next[key]
      } else {
        next[key] = {
          ...current,
          startAfterThreads: []
        }
      }
    } else {
      next[key] = {
        ...current,
        startAfterThreads: unique
      }
    }
    this.composerDrafts = next
    this.persist()
    this.commitDraftNow(projectId, threadId)
  }

  clearStartAfterThreads(projectId: string, threadId: string): void {
    this.setStartAfterThreads(projectId, threadId, [])
  }

  /** The conversations attached to a thread's composer as context. */
  threadReferencesFor(projectId: string, threadId: string): ThreadContextReference[] {
    return this.entryFor(projectId, threadId).threadReferences
  }

  /**
   * Persist the conversations attached to a composer as context.
   *
   * An attachment carries no words of its own: the badge names the thread and
   * the hidden prompt names its id, so this only ever stores identities and never
   * rewrites the draft the user is typing.
   */
  setThreadReferences(
    projectId: string,
    threadId: string,
    references: ThreadContextReference[]
  ): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return
    const unique = uniqueThreadContextReferences(
      references.filter(
        (reference) =>
          isRecoveryIdentifier(reference.projectId) && isRecoveryIdentifier(reference.threadId)
      )
    )
    const key = recoveryDraftKey(projectId, threadId)
    const current = this.entryFor(projectId, threadId)
    if (current.threadReferences.length === unique.length) {
      const same = current.threadReferences.every(
        (reference, index) => reference.threadId === unique[index]?.threadId
      )
      if (same) return
    }

    const next = { ...this.composerDrafts }
    if (unique.length === 0) {
      if (!(key in next)) return
      if (
        current.text.length === 0 &&
        current.attachments.length === 0 &&
        current.projectReferences.length === 0 &&
        current.taskReferences.length === 0 &&
        current.promptReferences.length === 0 &&
        current.startAfterThreads.length === 0
      ) {
        delete next[key]
      } else {
        next[key] = { ...current, threadReferences: [] }
      }
    } else {
      next[key] = { ...current, threadReferences: unique }
    }
    this.composerDrafts = next
    this.persist()
    publishDraftActivity(projectId, threadId, this.hasDraftContent(projectId, threadId))
    this.commitDraftNow(projectId, threadId)
  }

  clearThreadReferences(projectId: string, threadId: string): void {
    this.setThreadReferences(projectId, threadId, [])
  }

  /** The persisted response-selection annotations attached to a thread's composer draft. */
  draftPromptReferences(projectId: string, threadId: string): QueuedResponseReference[] {
    return this.entryFor(projectId, threadId).promptReferences
  }

  /** Persist a thread's response-selection annotations, preserving any existing
   *  composer text/attachments so annotations never clobber the draft. */
  setPromptReferences(
    projectId: string,
    threadId: string,
    references: QueuedResponseReference[],
    typingComment = false
  ): void {
    const entry = this.entryFor(projectId, threadId)
    this.setDraft(
      projectId,
      threadId,
      entry.text,
      entry.attachments,
      entry.projectReferences,
      entry.taskReferences,
      references,
      typingComment
    )
  }

  /** The oldest queued message for a thread — the next one to be delivered. */
  queuedMessageFor(projectId: string, threadId: string): QueuedMessageEntry | null {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return null
    const queue = this.queuedMessages[recoveryDraftKey(projectId, threadId)]
    return queue?.[0] ?? null
  }

  /** Every queued message for a thread, oldest (next to send) first. */
  queuedMessagesFor(projectId: string, threadId: string): QueuedMessageEntry[] {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return []
    return this.queuedMessages[recoveryDraftKey(projectId, threadId)] ?? []
  }

  /** Number of queued messages waiting on a thread. */
  queuedMessageCount(projectId: string, threadId: string): number {
    return this.queuedMessagesFor(projectId, threadId).length
  }

  /** Enumerate every thread that currently has queued messages. */
  queuedMessageThreads(): Array<{ projectId: string; threadId: string }> {
    const threads: Array<{ projectId: string; threadId: string }> = []
    for (const key of Object.keys(this.queuedMessages)) {
      const queue = this.queuedMessages[key]
      if (!queue || queue.length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(key)
      } catch {
        continue
      }
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        isRecoveryIdentifier(parsed[0]) &&
        isRecoveryIdentifier(parsed[1])
      ) {
        threads.push({ projectId: parsed[0], threadId: parsed[1] })
      }
    }
    return threads
  }

  /** Queue a message behind any others already waiting for an idle agent
   *  (first in, first out — the oldest queued message sends first). */
  setQueuedMessage(projectId: string, threadId: string, entry: QueuedMessageEntryInput): void {
    const hasContext =
      entry.text.length > 0 ||
      entry.attachments.length > 0 ||
      Boolean(entry.promptContext) ||
      entry.promptReferences.length > 0 ||
      entry.projectReferences.length > 0 ||
      entry.taskReferences.length > 0
    if (
      !isRecoveryIdentifier(projectId) ||
      !isRecoveryIdentifier(threadId) ||
      typeof entry.text !== 'string' ||
      entry.text.length > MAX_DRAFT_LENGTH ||
      !hasContext
    ) {
      return
    }

    const key = recoveryDraftKey(projectId, threadId)
    const queue = this.queuedMessages[key]
    if (queue && queue[queue.length - 1] === entry) return

    const existingIds = (queue ?? []).map((queuedEntry) => queuedEntry.id)
    let id = entry.id && entry.id.length > 0 ? entry.id : uuidv7()
    while (existingIds.includes(id)) id = uuidv7()

    const next = { ...this.queuedMessages }
    if (!queue && Object.keys(next).length >= MAX_RECOVERY_DRAFTS) {
      const oldestKey = Object.keys(next)[0]
      if (oldestKey) delete next[oldestKey]
    }
    const persistedEntry: QueuedMessageEntry = {
      id,
      text: entry.text,
      attachments: entry.attachments,
      promptContext: entry.promptContext,
      promptReferences: entry.promptReferences,
      projectReferences: entry.projectReferences,
      presentation: entry.presentation,
      taskReferences: entry.taskReferences,
      ...(entry.planMode ? { planMode: true } : {}),
      startAfterThreads: entry.startAfterThreads
    }
    next[key] = [...(queue ?? []), persistedEntry]
    this.queuedMessages = next
    this.persistQueuedNow()
  }

  /** Rewrite the oldest queued message in place (e.g. editing its "starts
   *  after" dependencies). No-op when the thread has no queued message. */
  updateQueuedHead(projectId: string, threadId: string, entry: QueuedMessageEntryInput): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return
    const key = recoveryDraftKey(projectId, threadId)
    const queue = this.queuedMessages[key]
    if (!queue || queue.length === 0) return
    const next = { ...this.queuedMessages }
    next[key] = [
      {
        id: entry.id && entry.id.length > 0 ? entry.id : queue[0].id,
        text: entry.text,
        attachments: entry.attachments,
        promptContext: entry.promptContext,
        promptReferences: entry.promptReferences,
        projectReferences: entry.projectReferences,
        presentation: entry.presentation,
        taskReferences: entry.taskReferences,
        ...(entry.planMode ? { planMode: true } : {}),
        startAfterThreads: entry.startAfterThreads
      },
      ...queue.slice(1)
    ]
    this.queuedMessages = next
    this.persist()
  }

  /**
   * Move one queued message to another place in its thread's queue.
   *
   * The queue is a FIFO the dispatcher reads from its head, so this is the only
   * way a reader can change which message goes next: the entries themselves are
   * untouched, only their order changes. Returns true when the queue moved, so
   * a caller knows whether it has to re-read the head.
   */
  moveQueuedMessage(
    projectId: string,
    threadId: string,
    entryId: string,
    targetIndex: number
  ): boolean {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return false
    const key = recoveryDraftKey(projectId, threadId)
    const queue = this.queuedMessages[key]
    if (!queue || queue.length < 2 || !Number.isFinite(targetIndex)) return false
    const from = queue.findIndex((entry) => entry.id === entryId)
    if (from === -1) return false
    const to = Math.max(0, Math.min(queue.length - 1, Math.trunc(targetIndex)))
    if (from === to) return false
    const next = [...queue]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    this.queuedMessages = { ...this.queuedMessages, [key]: next }
    this.persistQueuedNow()
    return true
  }

  /**
   * Drop one queued message by its id, leaving the rest of the queue exactly as
   * it was. This is how a single row is edited or deleted: the queue is not a
   * stack of one message, so removing a row must never empty it.
   */
  removeQueuedMessage(projectId: string, threadId: string, entryId: string): boolean {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return false
    const key = recoveryDraftKey(projectId, threadId)
    const queue = this.queuedMessages[key]
    if (!queue || queue.length === 0) return false
    const remaining = queue.filter((entry) => entry.id !== entryId)
    if (remaining.length === queue.length) return false
    const next = { ...this.queuedMessages }
    if (remaining.length > 0) {
      next[key] = remaining
    } else {
      delete next[key]
    }
    this.queuedMessages = next
    this.persistQueuedNow()
    return true
  }

  /** Drop the oldest queued message once it has been consumed or discarded. */
  clearQueuedMessage(projectId: string, threadId: string): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return
    const key = recoveryDraftKey(projectId, threadId)
    const queue = this.queuedMessages[key]
    if (!queue || queue.length === 0) return
    const next = { ...this.queuedMessages }
    const remaining = queue.slice(1)
    if (remaining.length > 0) {
      next[key] = remaining
    } else {
      delete next[key]
    }
    this.queuedMessages = next
    this.persistQueuedNow()
  }

  /** Drop every queued message for a thread (Delete all). */
  clearAllQueuedMessages(projectId: string, threadId: string): void {
    if (!isRecoveryIdentifier(projectId) || !isRecoveryIdentifier(threadId)) return
    const key = recoveryDraftKey(projectId, threadId)
    if (!(key in this.queuedMessages)) return
    const next = { ...this.queuedMessages }
    delete next[key]
    this.queuedMessages = next
    this.persistQueuedNow()
  }

  reset(): void {
    const initial = emptyRendererRecoverySnapshot()
    this.activeView = initial.activeView
    this.lastContentView = initial.lastContentView
    this.lastViewBeforeSettings = initial.lastViewBeforeSettings
    this.selectedProjectId = initial.selectedProjectId
    this.selectedThread = initial.selectedThread
    this.composerDrafts = initial.composerDrafts
    this.queuedMessages = initial.queuedMessages
    removeRendererRecoveryState(this.storage)
  }

  toggleFavorite(modelKey: string): void {
    const idx = this.favoriteModels.indexOf(modelKey)
    if (idx === -1) {
      this.favoriteModels = [...this.favoriteModels, modelKey]
    } else {
      this.favoriteModels = this.favoriteModels.filter((k) => k !== this.favoriteModels[idx])
    }
    this.persist()
  }

  isFavorite(modelKey: string): boolean {
    return this.favoriteModels.includes(modelKey)
  }

  /**
   * Move a favorite to a new position relative to another favorite. The array
   * is stored oldest-first; the picker displays it reversed, so callers should
   * pass the position in storage order (the picker flips before forwarding).
   */
  reorderFavorite(draggedKey: string, targetKey: string, position: 'before' | 'after'): void {
    if (draggedKey === targetKey) return
    const favorites = [...this.favoriteModels]
    const draggedIndex = favorites.indexOf(draggedKey)
    if (draggedIndex === -1) return
    favorites.splice(draggedIndex, 1)
    const targetIndex = favorites.indexOf(targetKey)
    if (targetIndex === -1) return
    favorites.splice(position === 'before' ? targetIndex : targetIndex + 1, 0, draggedKey)
    this.favoriteModels = favorites
    this.persist()
  }

  addRecentModel(modelKey: string): void {
    this.recentModels = [modelKey, ...this.recentModels.filter((k) => k !== modelKey)].slice(0, 10)
    this.persist()
  }

  /** Removes one model from the chat-thread recently-used history (picker "x" button). */
  removeRecentModel(modelKey: string): void {
    const next = this.recentModels.filter((k) => k !== modelKey)
    if (next.length === this.recentModels.length) return
    this.recentModels = next
    this.persist()
  }

  toggleChatFavorite(modelKey: string): void {
    const idx = this.chatFavoriteModels.indexOf(modelKey)
    if (idx === -1) {
      this.chatFavoriteModels = [...this.chatFavoriteModels, modelKey]
    } else {
      this.chatFavoriteModels = this.chatFavoriteModels.filter(
        (k) => k !== this.chatFavoriteModels[idx]
      )
    }
    this.persist()
  }

  isChatFavorite(modelKey: string): boolean {
    return this.chatFavoriteModels.includes(modelKey)
  }

  /**
   * Move a chat favorite to a new position relative to another chat favorite.
   * The array is stored oldest-first; the picker displays it reversed, so
   * callers should pass the position in storage order.
   */
  reorderChatFavorite(draggedKey: string, targetKey: string, position: 'before' | 'after'): void {
    if (draggedKey === targetKey) return
    const favorites = [...this.chatFavoriteModels]
    const draggedIndex = favorites.indexOf(draggedKey)
    if (draggedIndex === -1) return
    favorites.splice(draggedIndex, 1)
    const targetIndex = favorites.indexOf(targetKey)
    if (targetIndex === -1) return
    favorites.splice(position === 'before' ? targetIndex : targetIndex + 1, 0, draggedKey)
    this.chatFavoriteModels = favorites
    this.persist()
  }

  addChatRecentModel(modelKey: string): void {
    this.chatRecentModels = [
      modelKey,
      ...this.chatRecentModels.filter((k) => k !== modelKey)
    ].slice(0, 10)
    this.persist()
  }

  /** Removes one model from the inbox-chat recently-used history (picker "x" button). */
  removeChatRecentModel(modelKey: string): void {
    const next = this.chatRecentModels.filter((k) => k !== modelKey)
    if (next.length === this.chatRecentModels.length) return
    this.chatRecentModels = next
    this.persist()
  }

  toggleAssistantFavorite(modelKey: string): void {
    const idx = this.assistantFavoriteModels.indexOf(modelKey)
    if (idx === -1) {
      this.assistantFavoriteModels = [...this.assistantFavoriteModels, modelKey]
    } else {
      this.assistantFavoriteModels = this.assistantFavoriteModels.filter(
        (k) => k !== this.assistantFavoriteModels[idx]
      )
    }
    this.persist()
  }

  /**
   * Move an assistant favorite to a new position relative to another one. The
   * array is stored oldest-first; the picker displays it reversed, so callers
   * should pass the position in storage order.
   */
  reorderAssistantFavorite(
    draggedKey: string,
    targetKey: string,
    position: 'before' | 'after'
  ): void {
    if (draggedKey === targetKey) return
    const favorites = [...this.assistantFavoriteModels]
    const draggedIndex = favorites.indexOf(draggedKey)
    if (draggedIndex === -1) return
    favorites.splice(draggedIndex, 1)
    const targetIndex = favorites.indexOf(targetKey)
    if (targetIndex === -1) return
    favorites.splice(position === 'before' ? targetIndex : targetIndex + 1, 0, draggedKey)
    this.assistantFavoriteModels = favorites
    this.persist()
  }

  addAssistantRecentModel(modelKey: string): void {
    this.assistantRecentModels = [
      modelKey,
      ...this.assistantRecentModels.filter((k) => k !== modelKey)
    ].slice(0, 10)
    this.persist()
  }

  /** Removes one model from the assistant-task recently-used history (picker "x"). */
  removeAssistantRecentModel(modelKey: string): void {
    const next = this.assistantRecentModels.filter((k) => k !== modelKey)
    if (next.length === this.assistantRecentModels.length) return
    this.assistantRecentModels = next
    this.persist()
  }

  /**
   * The favorite list a model picker shows for a conversation family. Read
   * through this in reactive code: it resolves to the live $state array, so a
   * new favorite re-renders the picker that asked for it.
   */
  modelFavoritesFor(scope: ModelScope): string[] {
    if (scope === 'assistant') return this.assistantFavoriteModels
    if (scope === 'chat') return this.chatFavoriteModels
    return this.favoriteModels
  }

  /** The recently-used list a model picker shows for a conversation family. */
  modelRecentsFor(scope: ModelScope): string[] {
    if (scope === 'assistant') return this.assistantRecentModels
    if (scope === 'chat') return this.chatRecentModels
    return this.recentModels
  }

  /** Record a model as used by a conversation family (picker "Recent" row). */
  addModelRecentFor(scope: ModelScope, modelKey: string): void {
    if (scope === 'assistant') this.addAssistantRecentModel(modelKey)
    else if (scope === 'chat') this.addChatRecentModel(modelKey)
    else this.addRecentModel(modelKey)
  }

  /** Drop one model from a conversation family's recently-used history. */
  removeModelRecentFor(scope: ModelScope, modelKey: string): void {
    if (scope === 'assistant') this.removeAssistantRecentModel(modelKey)
    else if (scope === 'chat') this.removeChatRecentModel(modelKey)
    else this.removeRecentModel(modelKey)
  }

  toggleModelFavoriteFor(scope: ModelScope, modelKey: string): void {
    if (scope === 'assistant') this.toggleAssistantFavorite(modelKey)
    else if (scope === 'chat') this.toggleChatFavorite(modelKey)
    else this.toggleFavorite(modelKey)
  }

  reorderModelFavoriteFor(
    scope: ModelScope,
    draggedKey: string,
    targetKey: string,
    position: 'before' | 'after'
  ): void {
    if (scope === 'assistant') this.reorderAssistantFavorite(draggedKey, targetKey, position)
    else if (scope === 'chat') this.reorderChatFavorite(draggedKey, targetKey, position)
    else this.reorderFavorite(draggedKey, targetKey, position)
  }

  setAuditModel(modelKey: string, accountId?: string): void {
    this.auditModelKey = modelKey
    this.auditAccountId = accountId
    const parsed = parseModelKey(modelKey)
    if (parsed && !this.isFavorite(modelKey)) {
      this.addRecentModel(modelKey)
      return
    }
    this.persist()
  }

  private persist(): void {
    if (this.persistTimer !== undefined) clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      persistRendererRecoveryState(this.storage, this.snapshot())
    }, PERSIST_DEBOUNCE_MS)
  }

  /**
   * Write the recovery snapshot synchronously, bypassing the debounce.
   *
   * A queued message and a failure-restored draft are the only durable copies
   * of words the database has never seen. The trailing debounce exists for
   * keystroke-scale mutations; a queue or restore mutation is rare and is
   * exactly the moment a crash or force-quit must not be able to eat: without
   * this, a failed dispatch cleared the queue entry, restored only a draft in
   * memory, and a restart before the debounce fired lost the words entirely.
   */
  persistQueuedNow(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    persistRendererRecoveryState(this.storage, this.snapshot())
  }

  /** Write any pending state immediately (used on window hide/shutdown). */
  flushPersist(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    persistRendererRecoveryState(this.storage, this.snapshot())
    flushAllDraftCommits()
  }
}

export const rendererRecovery = new RendererRecoveryStore()
