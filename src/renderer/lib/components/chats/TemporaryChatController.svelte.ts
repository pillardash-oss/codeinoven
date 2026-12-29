import { invoke, subscribe } from '$lib/ipc.svelte'
import { agentRuns } from '$lib/stores/agent-runs.svelte'
import {
  contextSidebarState,
  type TemporaryChatContextTab
} from '$lib/stores/context-sidebar.svelte'
import { threadMessages } from '$lib/stores/thread-messages.svelte'
import type {
  AgentEvent,
  AgentMessage,
  AgentProviderIssue,
  AgentSessionStatus,
  PromptAttachment,
  ThreadSettings
} from '$shared/types'
import { DEFAULT_HARNESS } from '$shared/harness-default'
import type {
  ConversationController,
  SelectionAttachment,
  SendPayload
} from '../threads/ConversationController.svelte'
import type { ResponseReferenceAnchor } from '$lib/stores/response-references.svelte'

/**
 * Conversation adapter for temporary side chats.
 *
 * This is deliberately thin: the conversation itself (messages, streaming
 * parts, busy state, working trace, error/run state) lives in the same
 * `threadMessages` / `agentRuns` pipeline that drives regular threads, keyed
 * by `projectId:temporaryChatId`. The controller only supplies what is
 * peculiar to a side chat:
 *
 * - the read-only temporary-chat backend transports,
 * - the seeded explain prompt (committed as a sent user message at open time),
 * - the session binding when the isolated harness session comes up,
 * - the inactivity-expiry lifecycle and selection reference management.
 */
export class TemporaryChatController implements ConversationController {
  readonly kind = 'temporary-chat' as const
  readonly projectId: string
  readonly conversationId: string
  /** Durable thread this side chat hangs off; capability discovery resolves
   *  project scope against it because a side chat owns no Thread row. */
  readonly parentThreadId: string

  #tab: TemporaryChatContextTab
  #unsubscribeEvent: (() => void) | null = null
  #unsubscribeExpiry: (() => void) | null = null
  #mounted = false
  /** Keep-alive for a card's countdown while this side chat is in use. */
  #activityTimer: ReturnType<typeof setInterval> | null = null

  constructor(tab: TemporaryChatContextTab) {
    this.#tab = tab
    this.projectId = tab.projectId
    this.conversationId = tab.temporaryChatId
    this.parentThreadId = tab.threadId
  }

  get settings(): ThreadSettings {
    return this.#tab.settings
  }

  updateSettings(updated: ThreadSettings): void {
    this.#tab.settings = updated
  }

  get messages(): AgentMessage[] {
    return threadMessages.messages(this.projectId, this.conversationId)
  }

  get loaded(): boolean {
    return threadMessages.loaded(this.projectId, this.conversationId)
  }

  get loading(): boolean {
    return threadMessages.loading(this.projectId, this.conversationId)
  }

  get hasOlder(): boolean {
    return false
  }

  get busy(): boolean {
    return agentRuns.isVisiblyBusy(this.projectId, this.conversationId)
  }

  get error(): string {
    return threadMessages.error(this.projectId, this.conversationId)
  }

  get runIssue(): AgentProviderIssue | null {
    return threadMessages.runIssue(this.projectId, this.conversationId)
  }

  get status(): AgentSessionStatus | null {
    const issue = this.runIssue
    if (!issue) return null
    return { state: 'error', issue }
  }

  get activeTurnStartTime(): number | undefined {
    return agentRuns.busySince(this.projectId, this.conversationId)
  }

  get references(): ResponseReferenceAnchor[] {
    if (!this.#tab.selectionAttached || this.#tab.selections.length === 0) return []
    return this.#tab.selections.map((selection, index) => ({
      id: selection.id,
      label: `Selection ${index + 1}`,
      text: selection.text,
      ...(selection.comment ? { comment: selection.comment } : {}),
      ...(selection.messageId === undefined ? {} : { messageId: selection.messageId }),
      ...(selection.startOffset === undefined ? {} : { startOffset: selection.startOffset }),
      ...(selection.endOffset === undefined ? {} : { endOffset: selection.endOffset })
    }))
  }

  removeReference(id: string): void {
    this.#tab.selections = this.#tab.selections.filter((selection) => selection.id !== id)
    if (this.#tab.selections.length === 0) this.#tab.selectionAttached = false
    this.#touch()
  }

  clearReferences(): void {
    this.#tab.selections = []
    this.#tab.selectionAttached = false
    this.#touch()
  }

  /** Attach a passage to the composer and name the reference it became, so the
   *  comment editor opens on it exactly as it does in a thread. */
  addSelection(selection: SelectionAttachment): string | null {
    if (!selection.text.trim() || this.#tab.expired) return null
    const id = crypto.randomUUID()
    this.#tab.selections = [...this.#tab.selections, { id, ...selection }]
    this.#tab.selectionAttached = true
    this.#touch()
    return id
  }

  /** Save or clear the comment on one attached passage. */
  updateReferenceComment(id: string, comment: string): void {
    const trimmed = comment.trim()
    this.#tab.selections = this.#tab.selections.map((selection) =>
      selection.id === id ? { ...selection, comment: trimmed || undefined } : selection
    )
    this.#touch()
  }

  /** Drop a message and everything after it   the editing backend for side
   *  chats. Destroys the isolated harness session (its transcript still holds
   *  the removed span) and commits the kept conversation into the cache,
   *  keeping the message the edit rewrote. */
  async truncateBefore(messageId: string, keep?: AgentMessage): Promise<AgentMessage[]> {
    return this.#deleteTemporaryMessages(messageId, 'down', keep)
  }

  /** Delete history around a message inside a side chat. */
  async removeAround(messageId: string, mode: 'down' | 'single' | 'up'): Promise<AgentMessage[]> {
    return this.#deleteTemporaryMessages(messageId, mode)
  }

  async #deleteTemporaryMessages(
    messageId: string,
    mode: 'down' | 'single' | 'up',
    keep?: AgentMessage
  ): Promise<AgentMessage[]> {
    if (this.#tab.expired) return []
    const kept = await invoke(
      'agent:deleteTemporaryMessages',
      this.#tab.projectId,
      this.#tab.threadId,
      this.#tab.temporaryChatId,
      messageId,
      mode
    )
    threadMessages.applyKept(this.projectId, this.conversationId, kept, keep)
    // The replacement session only comes up on the next send; drop the stale
    // binding so its streamed events are not filtered against the dead one.
    this.#tab.sessionId = null
    this.#touch()
    return kept
  }

  mount(): void {
    if (this.#mounted) return
    this.#mounted = true

    // A side chat is what the reader is looking at, so it is the live transcript
    // until it closes: without this the thread that spawned it stayed the active
    // slot and every event of this chat was dropped as frozen, which left a side
    // chat that never streamed.
    threadMessages.setActive(this.projectId, this.conversationId)

    // A side chat opened from a question or secret card is the user working to
    // understand that card, so it holds the card's countdown for as long as the
    // chat is in use. Activity is re-pinged under the app's activity grace
    // period; when the chat closes the pings stop and the card resumes.
    if (this.#tab.sourceRequestId) this.#startActivityPing()

    this.#unsubscribeExpiry = subscribe('agent:temporaryChatExpired', (temporaryChatId) => {
      if (temporaryChatId === this.#tab.temporaryChatId) {
        contextSidebarState.expireTemporaryChat(this.#tab, false)
      }
    })

    // The shared event pipeline ignores events until a session is bound, so the
    // only event the controller listens for is the one that carries the binding.
    this.#unsubscribeEvent = subscribe('agent:event', (...args: unknown[]) => {
      const event = args[0] as AgentEvent | undefined
      if (!event || event.type !== 'temporary-chat.started') return
      if (event.temporaryChatId !== this.#tab.temporaryChatId) return
      this.#tab.sessionId = event.sessionId
      threadMessages.setSessionId(this.projectId, this.conversationId, event.sessionId)
    })

    // Remount into an already-started conversation: the store's session map
    // survives across mounts, but rebinding is idempotent and covers a store
    // entry that was cleared in between.
    if (this.#tab.sessionId) {
      threadMessages.setSessionId(this.projectId, this.conversationId, this.#tab.sessionId)
    }

    // Explain tabs carry an auto-prompt that should be sent immediately so the
    // user gets an explanation without having to type anything first. Show a
    // short action label in the UI while still sending the full instruction to
    // the agent.
    const alreadyStarted = this.#tab.sessionStarted
    if (this.#tab.autoPrompt && !this.#tab.autoPromptSent && !alreadyStarted) {
      const autoPrompt = this.#tab.autoPrompt
      this.#tab.autoPromptSent = true
      const displayText = this.#tab.mode === 'elaborate' ? this.#tab.title || 'Explain' : autoPrompt
      void this.send({
        text: displayText,
        attachments: [],
        promptReferences: [],
        transportText: autoPrompt
      })
    }

    if (alreadyStarted) {
      // Remount hygiene: expire a side chat whose backend counterpart is gone
      // but never while a turn is in flight, since `sendTemporaryPrompt` only
      // registers the backend chat after assembling the isolated session.
      const temporaryChatId = this.#tab.temporaryChatId
      void invoke('agent:getTemporaryChatStatus', temporaryChatId)
        .then((status) => {
          if (!status) return
          if (this.#tab.temporaryChatId !== temporaryChatId || this.#tab.expired) return
          if (!status.active) {
            // A turn still assembling its backend session has not registered the
            // temporary chat yet. Only an absent chat with no unanswered dispatch
            // means the backend really is gone (expired or closed) and the
            // renderer's optimistic run state must not outlive it.
            if (agentRuns.isAwaitingDispatch(this.projectId, this.conversationId)) return
            agentRuns.setIdle(this.projectId, this.conversationId)
            threadMessages.setWaitingIssue(this.projectId, this.conversationId, null)
            contextSidebarState.expireTemporaryChat(this.#tab, false)
            return
          }
          // Reconcile the run state with the backend on remount. A temporary chat
          // has no durable thread row or session restore of its own, so the
          // completed response can be loaded while the renderer still holds the
          // optimistic busy flag from the send that started it. A reader opened
          // from a completion notification must land on a finished chat, not a
          // working one with a live Stop button.
          if (status.working) {
            if (!agentRuns.isBusy(this.projectId, this.conversationId)) {
              agentRuns.setBusy(
                this.projectId,
                this.conversationId,
                true,
                this.#latestUserMessageId()
              )
            }
          } else {
            agentRuns.setIdle(this.projectId, this.conversationId)
            threadMessages.setWaitingIssue(this.projectId, this.conversationId, null)
          }
          if (status.expiresAt) contextSidebarState.touchTemporaryChat(this.#tab, status.expiresAt)
        })
        .catch(() => {
          // Teardown races can reject this probe; the expiry watchdog covers it.
        })
    }
  }

  unmount(): void {
    this.#mounted = false
    // The side chat is leaving the screen, so the thread underneath it becomes
    // the live transcript again (see `setActive` in `mount`).
    threadMessages.releaseActive(this.projectId, this.conversationId)
    this.#stopActivityPing()
    this.#unsubscribeExpiry?.()
    this.#unsubscribeEvent?.()
    this.#unsubscribeExpiry = null
    this.#unsubscribeEvent = null
  }

  /** Hold the originating card's countdown while this side chat is in use. */
  #startActivityPing(): void {
    if (this.#activityTimer !== null) return
    const ping = (): void => {
      if (this.#tab.expired) {
        this.#stopActivityPing()
        return
      }
      void invoke('agent:userActivity').catch(() => {
        // Best-effort: the next ping retries while the chat stays open.
      })
    }
    ping()
    this.#activityTimer = setInterval(ping, 20_000)
  }

  #stopActivityPing(): void {
    if (this.#activityTimer === null) return
    clearInterval(this.#activityTimer)
    this.#activityTimer = null
  }

  clearError(): void {
    threadMessages.clearLoadError(this.projectId, this.conversationId)
  }

  clearStatus(): void {
    threadMessages.setRunIssue(this.projectId, this.conversationId, null)
    threadMessages.clearLoadError(this.projectId, this.conversationId)
  }

  async load(): Promise<void> {
    await threadMessages.loadTemporary(this.projectId, this.conversationId)
  }

  async loadOlder(): Promise<void> {
    // Temporary chats have no older-history pagination.
  }

  async abort(): Promise<void> {
    if (!agentRuns.isBusy(this.projectId, this.conversationId) || this.#tab.expired) return
    try {
      await invoke(
        'agent:abortTemporaryChat',
        this.#tab.projectId,
        this.#tab.threadId,
        this.#tab.temporaryChatId
      )
    } catch (error) {
      threadMessages.setRunIssue(this.projectId, this.conversationId, {
        kind: 'unknown',
        message: error instanceof Error ? error.message : 'The request could not be stopped.',
        harnessId: this.#tab.settings.harnessId ?? DEFAULT_HARNESS,
        retryable: false
      })
    }
  }

  /**
   * Whether a payload carries something of its own, so the typed text is
   * optional.
   *
   * The composer already decides a send is possible on exactly this rule (a
   * commented passage, or an attached file, is the message). A side chat that
   * demanded text on top of it dropped the send after the composer had handed
   * its draft away, which looked like a send button that did nothing.
   */
  #carriesPayload(attachments: PromptAttachment[]): boolean {
    return (
      attachments.length > 0 ||
      this.references.some((reference) => Boolean(reference.comment?.trim()))
    )
  }

  async send(payload: SendPayload): Promise<void> {
    const {
      text,
      attachments,
      transportText,
      promptReferences: _promptReferences,
      userMessageId: payloadUserMessageId,
      direct
    } = payload
    const prompt = text.trim()
    const backendPrompt = (transportText ?? text).trim()
    if (this.#tab.expired) return
    if (!prompt && !backendPrompt && !this.#carriesPayload(attachments)) return
    // A force-send (the steer shortcut) belongs to the turn that is running:
    // opening a second turn on the very same session would run two turns at
    // once and orphan the first reply. A plain send never reaches this branch
    // while busy   ThreadView parks it in the side chat's queue instead.
    if (direct && agentRuns.isBusy(this.projectId, this.conversationId)) {
      await this.steer(payload)
      return
    }

    this.#touch()

    const references = this.#selectionReferences()
    const userMessageId = payloadUserMessageId ?? this.#tab.autoPromptMessageId ?? undefined
    this.#tab.autoPromptMessageId = null
    // The parent-conversation recap rides only the very first turn.
    const initialContext =
      threadMessages.messages(this.projectId, this.conversationId).length <= 1
        ? this.#tab.initialContext
        : undefined

    this.#tab.selections = []
    this.#tab.selectionAttached = false
    this.#tab.sessionStarted = true

    try {
      await threadMessages.sendTemporary(
        this.#tab.projectId,
        this.#tab.threadId,
        this.#tab.temporaryChatId,
        this.#tab.settings,
        {
          text: prompt,
          transportText: backendPrompt,
          attachments,
          references,
          initialContext,
          userMessageId
        }
      )
      this.#touch()
    } catch (error) {
      if (this.#tab.expired) return
      if (
        error instanceof Error &&
        (error.name === 'TemporaryChatCancelledError' ||
          error.message.includes('Temporary chat stopped by user') ||
          error.message.includes('Temporary chat closed'))
      ) {
        // Expected teardown while the turn was in flight   settle quietly.
        this.clearError()
        return
      }
    } finally {
      this.#syncTemporaryLifecycle()
    }
  }

  async steer(payload: SendPayload): Promise<void> {
    const { text, attachments, promptReferences: _promptReferences } = payload
    const prompt = text.trim()
    if (!agentRuns.isBusy(this.projectId, this.conversationId) || this.#tab.expired) return
    if (!prompt && !this.#carriesPayload(attachments)) return

    this.#touch()
    const references = this.#selectionReferences()
    this.#tab.sessionStarted = true

    try {
      await threadMessages.steerTemporary(
        this.#tab.projectId,
        this.#tab.threadId,
        this.#tab.temporaryChatId,
        this.#tab.settings,
        prompt,
        attachments,
        references
      )
      this.#touch()
    } catch (error) {
      if (this.#tab.expired) return
      if (error instanceof Error && error.message.includes('no longer active')) {
        this.clearError()
        return
      }
    } finally {
      this.#syncTemporaryLifecycle()
    }
  }

  #latestUserMessageId(): string | undefined {
    const messages = threadMessages.messages(this.projectId, this.conversationId)
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.role === 'user') return message.id
    }
    return undefined
  }

  #selectionReferences(): ResponseReferenceAnchor[] {
    if (!this.#tab.selectionAttached) return []
    const references = this.references
    this.#tab.selections = []
    this.#tab.selectionAttached = false
    return references
  }

  #touch(): void {
    if (this.#tab.expired) return
    contextSidebarState.touchTemporaryChat(this.#tab)
    if (!this.#tab.sessionStarted) return
    const temporaryChatId = this.#tab.temporaryChatId
    void invoke('agent:touchTemporaryChat', temporaryChatId)
      .then((status) => {
        if (!status) return
        if (this.#tab.temporaryChatId !== temporaryChatId || this.#tab.expired) return
        // Same registration race as mount: a busy turn may still be creating
        // the backend chat, so only expire when nothing is in flight.
        if (!status.active && !agentRuns.isBusy(this.projectId, this.conversationId)) {
          contextSidebarState.expireTemporaryChat(this.#tab, false)
          return
        }
        if (status.expiresAt) contextSidebarState.touchTemporaryChat(this.#tab, status.expiresAt)
      })
      .catch(() => {
        // Best-effort keep-alive; the expiry watchdog covers failures.
      })
  }

  /** Keep the tab's inactivity window fresh after turn activity. */
  #syncTemporaryLifecycle(): void {
    if (this.#tab.temporaryChatId && !this.#tab.expired) {
      contextSidebarState.touchTemporaryChat(this.#tab)
    }
  }
}
