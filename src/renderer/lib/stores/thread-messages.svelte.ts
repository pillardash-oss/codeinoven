/**
 * Navigation-safe cache for thread messages.
 *
 * Messages are kept keyed by thread so switching away and back does not lose
 * optimistic user messages or the in-progress agent turn. The store reconciles
 * server state with local optimistic state and applies streaming agent events
 * even when the thread view is not mounted. The reactive cache, reveal
 * batching, and session routing live in `thread-messages-cache.svelte.ts`, the
 * pure merge rules in `thread-messages-merge.ts`, and streaming/event
 * application in `thread-messages-events.svelte.ts`.
 */
import { invoke, subscribe, subscribeGuarded } from '$lib/ipc.svelte'
import { perfSpan } from '$lib/perf-trace'
import { ipcErrorMessage } from '$lib/ipc-errors'
import { composeMarkAttachments } from '$lib/annotation-composite'
import { agentRuns } from '$lib/stores/agent-runs.svelte'
import { turnWaitsOnSubagents } from '$lib/subagent-wait'
import { messageId as createMessageId } from '$shared/id'
import { classifyProviderIssue, parseUsageResetAt } from '$shared/provider-issue'
import { ThreadMessagesCache } from './thread-messages-cache.svelte'
import { rendererRecovery } from './renderer-recovery.svelte'
import { threadTraceCache } from './thread-trace-cache.svelte'
import { ThreadMessagesEvents } from './thread-messages-events.svelte'
import {
  EMPTY_MESSAGES,
  pageOpensNewestTurn,
  threadKey,
  THREAD_MESSAGE_PRELOAD_WINDOW,
  type ThreadMessagesEntry
} from './thread-messages-merge'
import type {
  AgentEvent,
  AgentMessage,
  AgentPart,
  AgentProviderIssue,
  HeldSteerPayload,
  PromptAttachment,
  PromptAssignmentTaskReference,
  PromptProjectReference,
  PromptReference,
  RemoteAgentEventPayload,
  SpecActionIntent,
  ThreadSettings,
  UserMessagePresentation
} from '$shared/types'

export { THREAD_MESSAGE_PRELOAD_WINDOW }

/**
 * How many messages a hover hints with.
 *
 * A pointer crossing a row is intent, not a decision: the row is the candidate
 * for the next slot and the user changes their mind by moving on. So the hint is
 * deliberately small — the newest turn's rows and nothing else — and the rest of
 * the window belongs to the open.
 */
const THREAD_MESSAGE_HINT_WINDOW = 4

/**
 * Add the annotated pictures a message's media marks need.
 *
 * A mark is stored as coordinates over a picture the agent published, which the
 * model cannot see. The picture is rebuilt with the marks drawn on it exactly
 * once, here, so every path into a send   the composer, a queued message, a
 * headless delivery   carries the same annotated attachment without each caller
 * having to remember to build it. A mark on a video frame composes that second's
 * frame, so a frame annotation costs the caller nothing extra either.
 */
async function withMarkAttachments(
  projectId: string,
  threadId: string,
  attachments: PromptAttachment[],
  references: readonly PromptReference[] | undefined
): Promise<PromptAttachment[]> {
  if (!references?.some((reference) => reference.kind === 'image')) return attachments
  const composed = await composeMarkAttachments({
    projectId,
    scope: { kind: 'project', projectId, threadId },
    references
  })
  return composed.length > 0 ? [...attachments, ...composed] : attachments
}

/** What a user message needs to be built from, on the optimistic side of a send
 *  or an edit. */
interface UserMessageParts {
  id: string
  text: string
  attachments: PromptAttachment[]
  promptReferences?: PromptReference[]
  projectReferences?: PromptProjectReference[]
  presentation?: UserMessagePresentation
  createdAt: number
}

/**
 * The user message the transcript shows before the mirror answers.
 *
 * One builder for both paths that put words on screen: a send appends it at the
 * tail, an edit rewrites the row it already occupies. Keeping them identical is
 * what lets an edited message keep its identity instead of being re-created.
 */
function buildUserMessage(input: UserMessageParts): AgentMessage {
  const { id, text, attachments, promptReferences, projectReferences, presentation, createdAt } =
    input
  return {
    id,
    role: 'user',
    origin: 'user',
    visibility: 'conversation',
    parts: [
      ...(!presentation
        ? [
            {
              type: 'text' as const,
              id: `${id}-text`,
              messageID: id,
              text
            }
          ]
        : []),
      ...attachments.map((file, index): AgentPart => ({
        type: 'file',
        id: `${id}-file-${index}`,
        messageID: id,
        mime: file.mime,
        url: file.url,
        filename: file.filename
      })),
      ...(presentation
        ? [
            {
              type: 'user-presentation' as const,
              id: `${id}-presentation`,
              messageID: id,
              presentation
            }
          ]
        : [])
    ],
    references: promptReferences?.length ? promptReferences : undefined,
    projectReferences: projectReferences?.length ? projectReferences : undefined,
    createdAt,
    completedAt: createdAt
  }
}

/** The app action a message records, when it records one instead of typed text. */
function userMessagePresentation(message: AgentMessage): UserMessagePresentation | undefined {
  const part = message.parts.find((candidate) => candidate.type === 'user-presentation')
  return part?.type === 'user-presentation' ? part.presentation : undefined
}

/**
 * One older page fetched to reach the newest turn's opening prompt.
 *
 * The first version of this was a hundred rows, four pages deep: an open could
 * therefore read, reconcile and deeply proxy more than four hundred messages
 * before painting anything, which is the work that made a click feel like it
 * hammered the machine. A turn that long is rare, and the reader's own paging
 * reaches it in one gesture, so the alignment walk is now small enough to be
 * affordable on every open and bounded so it can never become the whole cost.
 */
const TURN_ALIGNMENT_PAGE_SIZE = 24
/**
 * How many older pages a bounded load may add to reach that prompt.
 *
 * Two pages of `TURN_ALIGNMENT_PAGE_SIZE` plus the mounted window caps an open at
 * roughly sixty messages. Past that the conversation is left to the reader's own
 * paging rather than turning a navigation into an unbounded read.
 */
const MAX_TURN_ALIGNMENT_PAGES = 2

class ThreadMessagesStore {
  /**
   * Loads in flight, with what each one was asked for.
   *
   * The hint flag is part of the key's value rather than an afterthought: a
   * hover reads four messages, an open reads its aligned window, and they share
   * one map. Without the flag an open that arrived while a hint was still
   * flying joined the hint's promise and was satisfied by four messages, so the
   * open read nothing and the conversation painted a tail it had not chosen.
   */
  #loadPromises = new Map<string, { promise: Promise<void>; hint: boolean }>()
  /** Rows an edit rewrote, waiting for the send that owns them. A send under one
   *  of these ids brings the row up to date in place instead of reusing it
   *  untouched, and never appends a second copy of the same prompt. */
  #editedMessageIds = new Set<string>()
  private cache = new ThreadMessagesCache()
  private events = new ThreadMessagesEvents(this.cache, (projectId, threadId) => {
    void this.mergeTurnAlignedTail(projectId, threadId, THREAD_MESSAGE_PRELOAD_WINDOW).catch(
      () => {}
    )
  })

  /** Reactive cache keyed by `projectId:threadId`. */
  get threads() {
    return this.cache.threads
  }

  constructor() {
    subscribe('agent:event', (...args: unknown[]) => {
      const event = args[0] as AgentEvent | undefined
      if (event) this.events.handle(event)
    })
    // A sibling instance writes into the very mirror this cache holds, and this
    // process receives none of those writes, so main names the threads that
    // changed. A thread this window already cached is re-read from its tail
    // (additive, so a live turn keeps what it has); a thread it never cached
    // needs nothing here, because opening it takes the cold-load path that reads
    // the truth anyway.
    subscribeGuarded('thread:messagesChanged', (projectId: string, threadId: string) => {
      if (!this.loaded(projectId, threadId)) return
      void this.mergeTurnAlignedTail(projectId, threadId, THREAD_MESSAGE_PRELOAD_WINDOW)
    })
    // Another instance runs a thread this window may be showing. Its stream
    // reaches this process over the cross-instance bus, and applying it here is
    // what makes the conversation look like one room instead of two: the same
    // deltas, the same run state, the same trace the owning window renders.
    subscribeGuarded('agent:remoteEvent', (payload: RemoteAgentEventPayload) => {
      this.events.handleRemote(payload)
    })
  }

  /** Current message list for a thread, safe to use in deriveds/effects. */
  messages(projectId: string, threadId: string): AgentMessage[] {
    return this.cache.messages(projectId, threadId)
  }

  /**
   * Whether this thread's live turn is blocked on a sub-agent.
   *
   * Read straight off the cached transcript, the same reactive list the trace
   * renders, so the row's mark and the step card that caused it can never
   * disagree. A thread with no cached messages has no turn to wait on and
   * answers false.
   */
  waitsOnSubagents(projectId: string, threadId: string): boolean {
    // The event-tracked answer is current even while the transcript is frozen;
    // the loaded transcript is the fallback for a thread this window has not
    // seen an event for yet.
    const live = this.cache.waitingOnSubagentsLive(projectId, threadId)
    if (live !== null) return live
    return turnWaitsOnSubagents(this.cache.messages(projectId, threadId))
  }

  /**
   * Hold a thread's transcript as read by a mounted view.
   *
   * Returns the release. A streaming thread nobody is watching publishes on a
   * slow cadence instead of the frame cadence, which is what keeps a dozen
   * background runs from costing the renderer anything while the reader is
   * looking at one conversation.
   */
  retain(projectId: string, threadId: string): () => void {
    return this.cache.retain(projectId, threadId)
  }

  /**
   * The thread's transcript as of its last structural change: the same message
   * objects, but a reference that only moves when messages are added, removed,
   * or reshaped. A streamed delta does not touch it.
   *
   * Read it for identity, role, and timestamps only. The message objects are
   * shared with the live cache, so a part's text read through this array can
   * change under you without the reference moving.
   */
  structureMessages(projectId: string, threadId: string): AgentMessage[] {
    return this.cache.structureMessages.get(threadKey(projectId, threadId)) ?? EMPTY_MESSAGES
  }

  /** Changes whenever this thread's cached transcript is published. */
  streamRevision(projectId: string, threadId: string): number {
    return this.cache.streamRevision(projectId, threadId)
  }

  /** Seed a freshly created empty thread as instantly loaded so the
   *  composer never shows "Loading conversation..." and typing is
   *  available on the very first frame. Idempotent and never clobbers
   *  an already-loaded thread with history. */
  seedEmpty(projectId: string, threadId: string): void {
    this.cache.seedEmpty(projectId, threadId)
  }

  /** Whether the thread has finished its first load. */
  loaded(projectId: string, threadId: string): boolean {
    return this.cache.loaded(projectId, threadId)
  }

  /** Whether the thread is currently loading messages. */
  loading(projectId: string, threadId: string): boolean {
    return this.cache.loading(projectId, threadId)
  }

  hasOlder(projectId: string, threadId: string): boolean {
    return this.cache.hasOlder(projectId, threadId)
  }

  /** True while a large initial load is still being revealed in batches. */
  revealing(projectId: string, threadId: string): boolean {
    return this.cache.revealing(projectId, threadId)
  }

  async waitForLoad(projectId: string, threadId: string): Promise<void> {
    await this.#loadPromises.get(threadKey(projectId, threadId))?.promise
  }

  /** Last load error for the thread, if any. */
  error(projectId: string, threadId: string): string {
    return this.cache.error(projectId, threadId)
  }

  /** Terminal agent/session failure, kept separate from transcript-loading errors. */
  runIssue(projectId: string, threadId: string): AgentProviderIssue | null {
    return this.cache.runIssue(projectId, threadId)
  }

  setRunIssue(projectId: string, threadId: string, issue: AgentProviderIssue | null): void {
    this.cache.setRunIssue(projectId, threadId, issue)
  }

  /** The provider wait this conversation is parked on, if any. */
  waitingIssue(projectId: string, threadId: string): AgentProviderIssue | null {
    return this.cache.waitingIssue(projectId, threadId)
  }

  setWaitingIssue(projectId: string, threadId: string, issue: AgentProviderIssue | null): void {
    this.cache.setWaitingIssue(projectId, threadId, issue)
  }

  /** Whether this user message is held by the engine before harness delivery
   *  (the steer-undo window). */
  isSteerHeld(projectId: string, threadId: string, messageId: string): boolean {
    return this.cache.isSteerHeld(projectId, threadId, messageId)
  }

  /** Ask the engine to drop a held steer before it reaches the harness. */
  /** Drop a message the agent never received, after recall put it back in the composer. */
  removeUnsentMessage(projectId: string, threadId: string, messageId: string): void {
    this.cache.removeUnsentMessage(projectId, threadId, messageId)
  }

  /** Ask the engine to drop a held steer before it reaches the harness, and
   *  answer the original request so recall can restore it whole. */
  async discardSteer(
    projectId: string,
    threadId: string,
    messageId: string
  ): Promise<HeldSteerPayload | null> {
    return invoke('agent:discardSteer', projectId, threadId, messageId)
  }

  clearLoadError(projectId: string, threadId: string): void {
    this.cache.clearLoadError(projectId, threadId)
  }

  /** Bind a session ID to a thread so streaming events are routed correctly. */
  setSessionId(projectId: string, threadId: string, sessionId: string | undefined): void {
    this.cache.setSessionId(projectId, threadId, sessionId)
  }

  /**
   * The conversation a live session currently streams into, or null when no
   * conversation owns it.
   *
   * Events that carry nothing but a session id (permission requests) have no
   * conversation identity of their own; this is the same routing table the
   * streaming path uses, so temporary side chats and threads resolve
   * identically.
   */
  conversationForSession(sessionId: string): { projectId: string; conversationId: string } | null {
    return this.cache.conversationForSession(sessionId)
  }

  /** Load the authoritative mirror and merge it with local optimistic state. */
  async load(
    projectId: string,
    threadId: string,
    recentLimit?: number,
    /** A hint read: one small page, never extended back to a turn boundary. */
    hint = false
  ): Promise<void> {
    const key = threadKey(projectId, threadId)
    const existing = this.#loadPromises.get(key)
    if (existing) {
      // A hint is intent; an open is a decision. Only the open may be answered
      // by the hint's page, and it never is: it waits for the hint to land and
      // then takes its own aligned window. Two opens still share one read.
      if (hint || !existing.hint) return existing.promise
      await existing.promise.catch(() => {})
      const startedMeanwhile = this.#loadPromises.get(key)
      if (startedMeanwhile) return startedMeanwhile.promise
    }
    const loadPromise = this.#load(projectId, threadId, recentLimit, hint)
    this.#loadPromises.set(key, { promise: loadPromise, hint })
    try {
      await loadPromise
    } finally {
      if (this.#loadPromises.get(key)?.promise === loadPromise) this.#loadPromises.delete(key)
    }
  }

  /**
   * Load a temporary side chat from its harness mirror.
   *
   * Temporary conversations share every primitive with threads (cache entry,
   * reconcile merge, event application, busy tracking) and differ only in
   * where their mirror lives (`agent:loadTemporaryChatMessages`) and that the
   * mirror is unpaged.
   */
  async loadTemporary(projectId: string, conversationId: string): Promise<void> {
    const key = threadKey(projectId, conversationId)
    const existing = this.#loadPromises.get(key)
    if (existing) return existing.promise
    const loadPromise = (async (): Promise<void> => {
      const entry = this.cache.entry(projectId, conversationId)
      entry.loading = true
      entry.error = ''
      this.cache.notify(projectId, conversationId)
      try {
        const serverMessages = await invoke('agent:loadTemporaryChatMessages', conversationId)
        // A side chat owns no durable mirror: this renderer cache IS its visible
        // trail, and it is discarded only when the chat expires. The harness
        // transcript is not a reliable authority over that trail   a side chat
        // whose process was evicted, or whose native transcript is unavailable,
        // reports an empty (or user-only) history, and the thread reconcile
        // would then delete every cached answer from the view, leaving the user
        // staring at their own message. Merge additively instead: a snapshot may
        // add or refresh messages, never erase the answers already on screen.
        // Deliberate removals do not come through here   they arrive as the kept
        // conversation through `applyKept`.
        this.mergePage(projectId, conversationId, serverMessages)
        entry.hasOlder = false
        entry.loaded = true
      } catch (err) {
        entry.error = err instanceof Error ? err.message : 'Could not load messages.'
      } finally {
        entry.loading = false
        this.cache.notify(projectId, conversationId)
      }
    })()
    this.#loadPromises.set(key, { promise: loadPromise, hint: false })
    try {
      await loadPromise
    } finally {
      if (this.#loadPromises.get(key)?.promise === loadPromise) this.#loadPromises.delete(key)
    }
  }

  /**
   * Commit a pre-built message into a temporary conversation immediately,
   * used by side chats that must show their seeded selection prompt the instant
   * the tab opens, before any turn is submitted. The message joins the same
   * cache a thread uses, so later mirror reconciles merge against it.
   */
  seedMessage(projectId: string, conversationId: string, message: AgentMessage): void {
    this.cache.seedMessage(projectId, conversationId, message)
  }

  async #load(
    projectId: string,
    threadId: string,
    recentLimit?: number,
    hint = false
  ): Promise<void> {
    const entry = this.cache.entry(projectId, threadId)
    // The conversation read is the operation a user actually waits on, so it is
    // measured as a whole: the IPC call, the alignment pages, and the reconcile
    // that makes the rows renderable. `window` separates a bounded tail read
    // from an unbounded transcript read, and `attempt` shows a retry, which is
    // the difference between a slow boot and a failed one.
    const generation = this.#openGeneration
    const span = perfSpan('thread.messages.load', {
      projectId,
      threadId,
      window: recentLimit === undefined ? 'all' : recentLimit,
      cached: this.cache.messages(projectId, threadId).length
    })
    entry.loading = true
    entry.error = ''
    this.cache.notify(projectId, threadId)

    // A restored thread's first read lands while the main process is still
    // finishing its boot work, so a transient failure (the mirror pool briefly
    // saturated, an IPC reply racing teardown) must not leave the conversation
    // empty for the rest of the session. One bounded retry absorbs it; a real
    // failure is still reported so the view can offer a retry instead of an
    // endless "Loading conversation...".
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          let serverMessages: AgentMessage[]
          if (recentLimit === undefined) {
            serverMessages = await invoke('agent:loadMessages', projectId, threadId)
            entry.hasOlder = false
          } else {
            // Bounded loads are used by thread switching and hover preloads. They
            // must remain mirror-only: a new thread, or a thread whose latest
            // mirror page contains only a user message, is a valid bounded result.
            // Falling back here to agent:loadMessages turns a cheap navigation into
            // an unbounded provider transcript read and can freeze the renderer on
            // long sessions. Callers that explicitly need the provider transcript
            // must use load() without a limit.
            if (hint) {
              // No alignment walk. Reaching back to the prompt that opens the
              // newest turn can cost four more windows — hundreds of messages,
              // reconciled and published — for a slot the pointer may leave
              // without ever opening it. The open aligns; the hint does not.
              const page = await invoke(
                'thread:loadMessages',
                projectId,
                threadId,
                undefined,
                recentLimit
              )
              serverMessages = page.messages
              entry.hasOlder = page.hasOlder
            } else {
              const aligned = await this.#fetchTurnAlignedTail(projectId, threadId, recentLimit)
              serverMessages = aligned.messages
              entry.hasOlder = aligned.hasOlder
            }
          }
          // Another thread was opened while this read was in flight: the reader
          // is looking at that one now, so this answer is dropped unfinished
          // instead of reconciled, published and rendered off screen.
          if (generation !== this.#openGeneration) {
            span.end('abandoned', { messages: serverMessages.length, attempts: attempt + 1 })
            return
          }
          this.reconcile(projectId, threadId, serverMessages)
          entry.loaded = true
          entry.error = ''
          span.end('ok', {
            messages: serverMessages.length,
            attempts: attempt + 1,
            hasOlder: entry.hasOlder
          })
          return
        } catch (err) {
          entry.error = err instanceof Error ? err.message : 'Could not load messages.'
          this.cache.notify(projectId, threadId)
          if (attempt > 0) {
            span.fail(err, { attempts: attempt + 1 })
            return
          }
          if (generation !== this.#openGeneration) {
            span.end('abandoned', { attempts: attempt + 1 })
            return
          }
          await new Promise((resolve) => setTimeout(resolve, 200))
          // A newer load replaced this one (or the thread was dropped); its own
          // outcome owns the entry now.
          if (this.cache.entry(projectId, threadId) !== entry) return
        }
      }
    } finally {
      entry.loading = false
      this.cache.notify(projectId, threadId)
    }
  }

  /**
   * Read a bounded tail page, then keep reading older pages until the set holds
   * the prompt that opens the newest turn.
   *
   * A raw page lands wherever the row boundary falls, and on a long turn that
   * is deep inside the turn. The transcript then mounts a window beginning at a
   * working trace with the prompt that produced it still unloaded, so the user
   * message, its trace and the answer cannot be read together   the whole point
   * of one turn rendering as one block. Bounded by `MAX_TURN_ALIGNMENT_PAGES`,
   * so a pathological mega-turn cannot turn a navigation into an unbounded
   * read. Every caller that only needs the newest window goes through here.
   */
  async #fetchTurnAlignedTail(
    projectId: string,
    threadId: string,
    recentLimit: number
  ): Promise<{ messages: AgentMessage[]; hasOlder: boolean }> {
    const page = await invoke('thread:loadMessages', projectId, threadId, undefined, recentLimit)
    let messages = page.messages
    let hasOlder = page.hasOlder
    let alignmentPages = 0
    while (
      messages.length > 0 &&
      hasOlder &&
      !pageOpensNewestTurn(messages) &&
      alignmentPages < MAX_TURN_ALIGNMENT_PAGES
    ) {
      const oldest = messages[0]
      if (!oldest) break
      const older = await invoke(
        'thread:loadMessages',
        projectId,
        threadId,
        { createdAt: oldest.createdAt, id: oldest.id },
        Math.max(recentLimit, TURN_ALIGNMENT_PAGE_SIZE)
      )
      if (older.messages.length === 0) {
        hasOlder = false
        break
      }
      messages = [...older.messages, ...messages]
      hasOlder = older.hasOlder
      alignmentPages++
    }
    return { messages, hasOlder }
  }

  /**
   * Merge a bounded tail page into the cache, extended backwards until the
   * cache holds the prompt that opens the newest turn.
   *
   * This is the mirror-only refresh path (`thread:updated`, a resumed session,
   * a completed fork). It has to be turn-aligned for the same reason the cold
   * load is: a raw page merge marked the thread loaded with a window that began
   * mid-turn, and the next visit then skipped the aligned cold load because the
   * thread already read as loaded, leaving the newest turn rendered as a working
   * trace with no user message above it until "Load earlier messages" was
   * clicked. Additive (`mergePage`, never `reconcile`), so pages the cache
   * already holds stay held. Returns whether older history remains.
   */
  async mergeTurnAlignedTail(projectId: string, threadId: string, limit: number): Promise<boolean> {
    const entry = this.cache.entry(projectId, threadId)
    const cached = this.cache.messages(projectId, threadId)
    // A cache that already reaches the newest turn's prompt needs no older
    // page: the refresh only has to pick up rows that landed at the tail.
    if (cached.length > 0 && pageOpensNewestTurn(cached)) {
      const page = await invoke('thread:loadMessages', projectId, threadId, undefined, limit)
      entry.hasOlder = page.hasOlder
      this.cache.mergePage(projectId, threadId, page.messages)
      return page.hasOlder
    }
    const aligned = await this.#fetchTurnAlignedTail(projectId, threadId, limit)
    entry.hasOlder = aligned.hasOlder
    this.cache.mergePage(projectId, threadId, aligned.messages)
    return aligned.hasOlder
  }

  /** Bounded warmup for the message cache so opening the thread (sidebar
   *  click, Ctrl+Tab) renders instantly instead of showing the loading
   *  spinner. Non-destructive: merges into the cache, never marks read, and
   *  never clobbers newer live data. Skipped when the thread already has
   *  messages or a load is in flight. */
  async preload(projectId: string, threadId: string): Promise<void> {
    const entry = this.cache.entry(projectId, threadId)
    if (entry.loaded) return
    await this.load(projectId, threadId, THREAD_MESSAGE_HINT_WINDOW, true)
  }

  /**
   * Point the store at the transcript on screen, freezing the other slots.
   *
   * Called by the workspace when a thread is opened, and with `null` when the
   * app falls back to an empty state, where nothing on screen may keep working.
   */
  setActive(projectId: string | null, threadId: string | null): void {
    // A newer open supersedes whatever was still loading: the read in flight for
    // the thread the user left is abandoned where its own work would land, so it
    // can neither publish a transcript nobody is looking at nor spend the
    // renderer reconciling one. The main-process read still finishes (an IPC call
    // cannot be recalled), but nothing waits for it and nothing is done with it.
    this.#openGeneration += 1
    this.cache.setActive(projectId, threadId)
  }

  /**
   * The open that owns the screen. A load records this when it starts and drops
   * its work if another thread has been opened since.
   */
  #openGeneration = 0

  /**
   * Take a conversation off the stack of what is on screen, handing the live
   * slot back to the surface below it.
   *
   * A temporary side chat uses this: it opens over the thread that spawned it,
   * so closing it must make that thread live again instead of leaving it frozen.
   */
  releaseActive(projectId: string, threadId: string): void {
    this.cache.releaseActive(projectId, threadId)
  }

  /** Whether this thread is the transcript currently on screen. */
  isActive(projectId: string, threadId: string): boolean {
    return this.cache.isActive(projectId, threadId)
  }

  /** Whether a thread's transcript is held frozen: in a slot, not on screen. */
  isFrozen(projectId: string, threadId: string): boolean {
    return this.cache.isFrozen(projectId, threadId)
  }

  /** Non-destructively merge server messages with the local cache. */
  reconcile(projectId: string, threadId: string, serverMessages: AgentMessage[]): void {
    this.cache.reconcile(
      projectId,
      threadId,
      serverMessages,
      agentRuns.currentTurnUserMessageId(projectId, threadId)
    )
  }

  /** Merge a bounded history page without discarding pages already loaded for the thread. */
  mergePage(projectId: string, threadId: string, pageMessages: AgentMessage[]): void {
    this.cache.mergePage(projectId, threadId, pageMessages)
  }

  private appendOptimistic(
    projectId: string,
    threadId: string,
    text: string,
    attachments: PromptAttachment[],
    userMessageId?: string,
    promptReferences?: PromptReference[],
    projectReferences?: PromptProjectReference[],
    presentation?: UserMessagePresentation
  ): { entry: ThreadMessagesEntry; messageId: string } {
    this.cache.flushReveal(threadKey(projectId, threadId))
    const entry = this.cache.entry(projectId, threadId)
    const messageId = userMessageId ?? createMessageId()
    const index = entry.messages.findIndex((candidate) => candidate.id === messageId)
    const existing = index >= 0 ? entry.messages[index] : undefined
    // A message already holding this ID is normally reused as-is: a pre-seeded
    // prompt (the side chat's explain prompt committed at open time) is already
    // exactly the row the send would build, and rewriting it would change part
    // ids the mirror later merges by. An edit is the exception   it owns its row
    // and the send has to bring the row up to what the agent actually receives
    // (annotated attachments included) without appending a second prompt.
    const edited = this.#editedMessageIds.delete(messageId)
    if (existing && !edited) return { entry, messageId }
    const optimistic = buildUserMessage({
      id: messageId,
      text,
      attachments,
      promptReferences,
      projectReferences,
      presentation,
      // An edit keeps the row's own timestamp, so the bubble is not replayed as
      // a brand-new arrival the reader has to watch fly in.
      createdAt: existing?.createdAt ?? Date.now()
    })
    entry.messages = existing
      ? [...entry.messages.slice(0, index), optimistic, ...entry.messages.slice(index + 1)]
      : [...entry.messages, optimistic]
    this.cache.notify(projectId, threadId)
    return { entry, messageId }
  }

  /**
   * Rewrite a user message in place and drop the history it replaces, in one
   * publish, before any IPC happens.
   *
   * Editing is a replacement of everything below the message, never of the
   * message itself: the reader's own words must never leave the conversation,
   * not for a frame and not while the mirror is truncated and the turn is
   * re-persisted. The message keeps its id and its position, so its bubble is
   * the same element before and after, and the new text is on screen at the
   * instant the edit is submitted.
   */
  beginEdit(
    projectId: string,
    threadId: string,
    messageId: string,
    text: string,
    attachments: PromptAttachment[],
    projectReferences: PromptProjectReference[],
    promptReferences: PromptReference[] = []
  ): AgentMessage | null {
    this.#editedMessageIds.add(messageId)
    return this.cache.applyEdit(projectId, threadId, messageId, (message) => {
      const edited = buildUserMessage({
        id: message.id,
        text,
        attachments,
        promptReferences,
        projectReferences,
        presentation: userMessagePresentation(message),
        createdAt: message.createdAt
      })
      // Keep the telemetry the row already carries: an edit replaces the words
      // and the history below them, not what the previous turn reported.
      return {
        ...edited,
        origin: message.origin,
        visibility: message.visibility
      }
    })
  }

  /**
   * Put a composer send on screen before the checks that decide where it goes.
   *
   * The composer empties on submit, and the gate reading, the Engineering stage
   * lookups and the session binding that follow are all IPC. Without this the
   * words leave the composer and reach the transcript a round-trip later, which
   * reads as the message vanishing. The row is marked as owned by the send, so
   * `send` rewrites it in place (annotated attachments included) instead of
   * reusing it as-is; `unstage` takes it back when the send is parked instead.
   */
  stage(
    projectId: string,
    threadId: string,
    messageId: string,
    text: string,
    attachments: PromptAttachment[],
    promptReferences?: PromptReference[],
    projectReferences?: PromptProjectReference[],
    presentation?: UserMessagePresentation
  ): void {
    this.appendOptimistic(
      projectId,
      threadId,
      text,
      attachments,
      messageId,
      promptReferences,
      projectReferences,
      presentation
    )
    this.#editedMessageIds.add(messageId)
  }

  /** Remove a staged row whose send never left (parked, refused or failed early). */
  unstage(projectId: string, threadId: string, messageId: string): void {
    this.#editedMessageIds.delete(messageId)
    const entry = this.cache.entry(projectId, threadId)
    if (!entry.messages.some((message) => message.id === messageId)) return
    entry.messages = entry.messages.filter((message) => message.id !== messageId)
    this.cache.notify(projectId, threadId)
  }

  private confirmOptimistic(
    projectId: string,
    threadId: string,
    entry: ThreadMessagesEntry,
    messageId: string,
    confirmed: AgentMessage
  ): void {
    const index = entry.messages.findIndex((message) => message.id === messageId)
    if (index === -1) return
    entry.messages = [
      ...entry.messages.slice(0, index),
      confirmed,
      ...entry.messages.slice(index + 1)
    ]
    this.cache.notify(projectId, threadId)
  }

  /**
   * Reject an optimistic user message after its backend invoke failed.
   *
   * A temporary turn failure (`markNotSent: false`) is settled through the
   * provider-issue card pipeline instead: `agent:sendTemporaryPrompt` spans the
   * whole turn, so the invoke can reject mid-stream after the prompt was
   * already dispatched and even partially streamed, so stamping it "Not sent"
   * would be misleading; the card carries the classified message plus raw
   * error instead.
   */
  private rejectOptimistic(
    projectId: string,
    threadId: string,
    entry: ThreadMessagesEntry,
    messageId: string,
    error: unknown,
    options: { markNotSent?: boolean } = {}
  ): void {
    if (options.markNotSent === false) {
      // Keep the optimistic user prompt as-is; the card carries the failure.
      return
    }
    // The invoke rejection still carries Electron's wrapper, which names the
    // channel instead of the problem; the shared normalizer strips it so the
    // card reads as the failure the user has to act on.
    const messageError = ipcErrorMessage(error, 'Message failed to send.')
    entry.error = messageError
    // Keep the user's prompt when transport fails. Removing it makes a send
    // failure look like the conversation was wiped and loses retry context.
    entry.messages = entry.messages.map((message) =>
      message.id === messageId ? { ...message, error: messageError } : message
    )
    this.cache.notify(projectId, threadId)
  }

  /**
   * Settle a temporary chat turn whose backend invoke rejected (e.g. a
   * pre-dispatch usage-limit failure). Regular threads recover through
   * `session.idle`/`session.error` broadcast events, but a rejection that
   * happens before the harness session streams anything never produces those
   * events, so the busy flag set optimistically must be cleared here, and the
   * failure classified into the same provider-issue card pipeline regular
   * threads use (quota kind, retry countdown from the reset time).
   */
  #settleFailedTemporaryTurn(
    projectId: string,
    conversationId: string,
    harnessId: string,
    error: unknown
  ): void {
    const raw = error instanceof Error ? error.message : 'Message failed to send.'
    const message = ipcErrorMessage(error, raw)
    const kind = classifyProviderIssue(message)
    const retryAt =
      kind === 'quota' || kind === 'rate_limit' ? parseUsageResetAt(message) : undefined
    this.cache.setRunIssue(projectId, conversationId, {
      kind,
      message,
      rawError: raw,
      harnessId: harnessId || 'unknown',
      retryable: true,
      ...(retryAt === undefined ? {} : { retryAt })
    })
    agentRuns.setIdle(projectId, conversationId)
  }

  /**
   * Send a user message. Inserts an optimistic message immediately, persists it
   * on the server, and reconciles the optimistic ID with the confirmed ID.
   * Returns the message ID so callers can synchronously act on the optimistic
   * message (e.g. scroll to it).
   */
  async send(
    projectId: string,
    threadId: string,
    settings: ThreadSettings,
    text: string,
    attachments: PromptAttachment[],
    specAction: SpecActionIntent | undefined,
    userMessageId?: string,
    prepare?: () => Promise<void>,
    promptContext?: string,
    promptReferences?: PromptReference[],
    projectReferences?: PromptProjectReference[],
    presentation?: UserMessagePresentation,
    taskReferences?: PromptAssignmentTaskReference[]
  ): Promise<string> {
    this.cache.setRunIssue(projectId, threadId, null)
    // The annotated picture is built before the optimistic message, so the
    // message the user sees is carrying exactly what the agent receives.
    const outgoing = await withMarkAttachments(projectId, threadId, attachments, promptReferences)
    const { entry, messageId } = this.appendOptimistic(
      projectId,
      threadId,
      text,
      outgoing,
      userMessageId,
      promptReferences,
      projectReferences,
      presentation
    )
    // The turn now carries this draft, so the composer slot empties here for
    // every surface at once: the words, the annotations, and the shared row
    // other instances and windows read. Every delivery path comes through here
    // (composer, queued card, headless dictation), so no path can leave a draft
    // behind that another window would restore as a message already sent.
    rendererRecovery.clearSentDraft(projectId, threadId)

    try {
      await prepare?.()
      const confirmed = await invoke(
        'agent:sendPrompt',
        projectId,
        threadId,
        settings,
        text,
        outgoing,
        specAction,
        messageId,
        promptContext,
        promptReferences,
        projectReferences,
        presentation,
        taskReferences
      )
      this.confirmOptimistic(projectId, threadId, entry, messageId, confirmed)
    } catch (err) {
      this.rejectOptimistic(projectId, threadId, entry, messageId, err)
      throw err
    }
    return messageId
  }

  /** Append a user message to the harness's active native turn. */
  async steer(
    projectId: string,
    threadId: string,
    text: string,
    attachments: PromptAttachment[],
    userMessageId?: string,
    promptContext?: string,
    promptReferences?: PromptReference[],
    projectReferences?: PromptProjectReference[],
    presentation?: UserMessagePresentation,
    taskReferences?: PromptAssignmentTaskReference[],
    planMode = false
  ): Promise<string> {
    this.cache.setRunIssue(projectId, threadId, null)
    const outgoing = await withMarkAttachments(projectId, threadId, attachments, promptReferences)
    const { entry, messageId } = this.appendOptimistic(
      projectId,
      threadId,
      text,
      outgoing,
      userMessageId,
      promptReferences,
      projectReferences,
      presentation
    )
    // A steered message is also the draft leaving the composer.
    rendererRecovery.clearSentDraft(projectId, threadId)
    // Hold the steered message optimistically: while the engine waits for the
    // turn's in-flight tool to end, the run stays anchored to the prompt it is
    // steering, so the held message renders under that turn's live working
    // trace instead of above it. An immediately-delivered steer is un-held by
    // its own result and opens its own trace shell; a failed steer drops the
    // hold with the optimistic message.
    entry.heldSteerIds.add(messageId)
    this.cache.notify(projectId, threadId)
    try {
      const result = await invoke(
        'agent:steerPrompt',
        projectId,
        threadId,
        text,
        outgoing,
        messageId,
        promptContext,
        promptReferences,
        projectReferences,
        presentation,
        taskReferences,
        planMode
      )
      if (!result.held) {
        entry.heldSteerIds.delete(messageId)
        agentRuns.setBusy(projectId, threadId, true, messageId)
      }
      this.confirmOptimistic(projectId, threadId, entry, messageId, result.message)
    } catch (error) {
      entry.heldSteerIds.delete(messageId)
      this.rejectOptimistic(projectId, threadId, entry, messageId, error)
      throw error
    }
    return messageId
  }

  /**
   * Send a turn into a temporary side chat.
   *
   * Temporary conversations are ordinary entries in this store, same
   * optimistic append, same mirror reconciliation, same event-driven busy
   * tracking. Only the backend transport differs (`agent:sendTemporaryPrompt`,
   * read-only, returns the final assistant message instead of the confirmed
   * user message), and the visible text may differ from the transport text
   * (the explain tab shows a short action label while sending the full
   * instruction).
   */
  async sendTemporary(
    projectId: string,
    threadId: string,
    conversationId: string,
    settings: ThreadSettings,
    options: {
      text: string
      transportText?: string
      attachments?: PromptAttachment[]
      references?: PromptReference[]
      initialContext?: string
      userMessageId?: string
    }
  ): Promise<void> {
    const {
      text,
      transportText,
      attachments = [],
      references,
      initialContext,
      userMessageId
    } = options
    this.cache.setRunIssue(projectId, conversationId, null)
    const { entry, messageId } = this.appendOptimistic(
      projectId,
      conversationId,
      text,
      attachments,
      userMessageId,
      references
    )
    agentRuns.setBusy(projectId, conversationId, true, messageId)
    agentRuns.beginDispatch(projectId, conversationId)
    try {
      const response = await invoke(
        'agent:sendTemporaryPrompt',
        projectId,
        threadId,
        conversationId,
        settings,
        transportText ?? text,
        attachments,
        references ?? [],
        initialContext,
        messageId,
        text
      )
      // The backend returns the authoritative final assistant message; merge it
      // through the same never-downgrade snapshot path a thread's mirror uses.
      if (response) this.mergePage(projectId, conversationId, [response])
    } catch (error) {
      // Do NOT stamp the optimistic user message "Not sent":
      // `agent:sendTemporaryPrompt` spans the entire turn, so a rejection can
      // arrive mid-stream after the prompt was dispatched and even partially
      // streamed. The failure settles through the provider-issue card pipeline
      // below, which shows the classified message plus the raw error modal.
      this.#settleFailedTemporaryTurn(projectId, conversationId, settings.harnessId, error)
      this.rejectOptimistic(projectId, conversationId, entry, messageId, error, {
        markNotSent: false
      })
      throw error
    }
  }

  /** Steer, append a user intervention into a temporary chat's active turn. */
  async steerTemporary(
    projectId: string,
    threadId: string,
    conversationId: string,
    settings: ThreadSettings,
    text: string,
    attachments: PromptAttachment[] = [],
    references: PromptReference[] = []
  ): Promise<void> {
    this.cache.setRunIssue(projectId, conversationId, null)
    const { entry, messageId } = this.appendOptimistic(
      projectId,
      conversationId,
      text,
      attachments,
      undefined,
      references
    )
    agentRuns.setBusy(projectId, conversationId, true, messageId)
    agentRuns.beginDispatch(projectId, conversationId)
    try {
      await invoke(
        'agent:steerTemporaryPrompt',
        projectId,
        threadId,
        conversationId,
        settings,
        text,
        attachments,
        references,
        messageId,
        text
      )
    } catch (error) {
      // Same as `sendTemporary`: never stamp "Not sent" onto a temporary turn;
      // the provider-issue card is the single, deep error surface.
      this.#settleFailedTemporaryTurn(projectId, conversationId, settings.harnessId, error)
      this.rejectOptimistic(projectId, conversationId, entry, messageId, error, {
        markNotSent: false
      })
      throw error
    }
  }

  /** Apply a streaming part update to the cached messages. */
  upsertPart(projectId: string, threadId: string, sessionId: string, part: AgentPart): void {
    this.events.upsertPart(projectId, threadId, sessionId, part)
  }

  /** Append streaming text to a specific part field. */
  applyDelta(
    projectId: string,
    threadId: string,
    sessionId: string,
    messageId: string,
    partId: string,
    field: string,
    delta: string
  ): void {
    this.events.applyDelta(projectId, threadId, sessionId, messageId, partId, field, delta)
  }

  /** Mark a message as completed and stamp reasoning end times. */
  markCompleted(
    projectId: string,
    threadId: string,
    sessionId: string,
    messageId: string,
    error?: string,
    compaction = false,
    tokens?: AgentMessage['tokens'],
    contextWindow?: number,
    contextUsed?: number,
    contextEstimated?: boolean,
    rateLimits?: AgentMessage['rateLimits'],
    credits?: AgentMessage['credits'],
    bankedResets?: AgentMessage['bankedResets'],
    harnessId?: string,
    providerId?: string
  ): void {
    this.events.markCompleted(
      projectId,
      threadId,
      sessionId,
      messageId,
      error,
      compaction,
      tokens,
      contextWindow,
      contextUsed,
      contextEstimated,
      rateLimits,
      credits,
      bankedResets,
      harnessId,
      providerId
    )
  }

  /** Apply provider account telemetry without creating a duplicate answer. */
  updateUsage(
    projectId: string,
    threadId: string,
    sessionId: string,
    messageId: string,
    tokens?: AgentMessage['tokens'],
    contextWindow?: number,
    contextUsed?: number,
    contextEstimated?: boolean,
    cost?: number,
    rateLimits?: AgentMessage['rateLimits'],
    credits?: AgentMessage['credits'],
    bankedResets?: AgentMessage['bankedResets'],
    harnessId?: string,
    providerId?: string
  ): void {
    this.events.updateUsage(
      projectId,
      threadId,
      sessionId,
      messageId,
      tokens,
      contextWindow,
      contextUsed,
      contextEstimated,
      cost,
      rateLimits,
      credits,
      bankedResets,
      harnessId,
      providerId
    )
  }

  /** Drop a message and everything after it from the cache. */
  async truncate(projectId: string, threadId: string, messageId: string): Promise<AgentMessage[]> {
    const kept = await invoke('agent:truncateMessages', projectId, threadId, messageId)
    this.cache.applyRemoval(projectId, threadId, kept)
    return kept
  }

  /**
   * The truncation half of an edit: drop the history below the edited message
   * in the mirror, and keep that message in the cache where the optimistic
   * rewrite already put it.
   *
   * The message is read back from the cache rather than passed in, so whatever
   * the send has rewritten it to by the time the mirror answers (its annotated
   * attachments, say) is what survives.
   */
  async truncateForEdit(
    projectId: string,
    threadId: string,
    messageId: string
  ): Promise<AgentMessage[]> {
    const kept = await invoke('agent:truncateMessages', projectId, threadId, messageId)
    const edited = this.cache
      .messages(projectId, threadId)
      .find((message) => message.id === messageId)
    this.cache.applyRemoval(projectId, threadId, kept, edited)
    return kept
  }

  /** Replace the cached messages of a conversation with the kept set returned
   *  by a temporary-chat history deletion, keeping the message an edit rewrote
   *  at the end of that set. */
  applyKept(projectId: string, threadId: string, kept: AgentMessage[], keep?: AgentMessage): void {
    this.cache.applyRemoval(projectId, threadId, kept, keep)
  }

  /**
   * Delete history around a message: `down` keeps the prefix before it,
   * `single` removes the message and its turn's work trace and splices the
   * neighbours together, `up` keeps only later messages.
   */
  async remove(
    projectId: string,
    threadId: string,
    messageId: string,
    mode: 'down' | 'single' | 'up'
  ): Promise<AgentMessage[]> {
    const kept = await invoke('agent:deleteMessages', projectId, threadId, messageId, mode)
    this.cache.applyRemoval(projectId, threadId, kept)
    return kept
  }

  /** Clear the cache for a thread (e.g. on deletion). */
  clear(projectId: string, threadId: string): void {
    this.cache.clear(projectId, threadId)
    // The working trace is cached per thread too, so a deleted thread must not
    // leave its fold behind for a later thread that reuses the id.
    threadTraceCache.forget(projectId, threadId)
  }
}

export const threadMessages = new ThreadMessagesStore()
