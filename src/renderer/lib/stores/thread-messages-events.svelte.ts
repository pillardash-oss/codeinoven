import { appendPartDelta, mergeStreamedPart } from '$shared/agent-part-merge'
import { subagentStatusIsTerminal } from '$lib/subagent-presentation'
import { partWaitsOnSubagents } from '$lib/subagent-wait'
import { agentRuns } from '$lib/stores/agent-runs.svelte'
import { logRendererDev } from '$lib/system/renderer-logger'
import { invoke } from '$lib/ipc.svelte'
import { SvelteSet } from 'svelte/reactivity'
import { messageText, threadKey } from './thread-messages-merge'
import type { ThreadMessagesCache } from './thread-messages-cache.svelte'
import type {
  AgentEvent,
  AgentMessage,
  AgentPart,
  BrainstormTraceUpdate,
  RemoteAgentEventPayload
} from '$shared/types'

/**
 * Streaming and agent-event application for thread messages.
 *
 * Applies live part updates and provider telemetry to the cache, and routes
 * `agent:event` payloads (including Brainstorm lifecycle events) to the
 * conversation that owns the session. All cache mutation goes through
 * ThreadMessagesCache so the reveal/notify batching stays in one place.
 */
export class ThreadMessagesEvents {
  constructor(
    private readonly cache: ThreadMessagesCache,
    /** Re-read a conversation's turn-aligned tail from the mirror. Supplied by
     *  the store that owns this cache, so adoption needs no import cycle. */
    private readonly refreshTail: (projectId: string, threadId: string) => void = () => {}
  ) {}

  /** Sessions already looked up, so an unroutable stream asks exactly once. */
  readonly #resolvedSessions = new SvelteSet<string>()

  /** In-flight wait parts per thread, tracked whether or not its transcript is frozen. */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- event bookkeeping, not reactive state
  readonly #waitingPartIds = new Map<string, SvelteSet<string>>()

  /** Resolve the thread an event belongs to, using the session binding first. */
  #waitTarget(event: AgentEvent): { projectId: string; threadId: string } | null {
    if ('sessionId' in event && typeof event.sessionId === 'string') {
      const target = this.cache.conversationForSession(event.sessionId)
      if (target) return { projectId: target.projectId, threadId: target.conversationId }
    }
    if (
      'projectId' in event &&
      'threadId' in event &&
      typeof event.projectId === 'string' &&
      typeof event.threadId === 'string'
    ) {
      return { projectId: event.projectId, threadId: event.threadId }
    }
    return null
  }

  /**
   * Keep the lightweight wait flag current from part and run events.
   *
   * This runs before the frozen-transcript guard: a background row still has
   * to say it is waiting on a sub-agent even though its transcript is not fed.
   */
  #trackWaitEvent(event: AgentEvent): void {
    const target = this.#waitTarget(event)
    if (!target) return
    const key = threadKey(target.projectId, target.threadId)
    if (event.type === 'message.part.updated') {
      const part = event.part
      const waits = partWaitsOnSubagents(part)
      const ids = this.#waitingPartIds.get(key) ?? new SvelteSet<string>()
      if (waits) {
        if (
          !ids.has(part.id) ||
          this.cache.waitingOnSubagentsLive(target.projectId, target.threadId) !== true
        ) {
          ids.add(part.id)
          this.#waitingPartIds.set(key, ids)
          this.cache.setWaitingOnSubagents(target.projectId, target.threadId, true)
        }
        return
      }
      if (ids.delete(part.id) && ids.size === 0) {
        this.#waitingPartIds.delete(key)
        this.cache.setWaitingOnSubagents(target.projectId, target.threadId, false)
      }
      return
    }
    if (event.type === 'session.idle' || event.type === 'session.error') {
      this.#waitingPartIds.delete(key)
      this.cache.setWaitingOnSubagents(target.projectId, target.threadId, false)
      return
    }
    if (event.type === 'session.status' && event.status.state !== 'working') {
      this.#waitingPartIds.delete(key)
      this.cache.setWaitingOnSubagents(target.projectId, target.threadId, false)
    }
  }

  /**
   * Bind a session this window has never been told about.
   *
   * One lookup per session id, best effort: when the main process still owns the
   * session, the binding lands and every later event of that turn routes
   * normally, and the turn-aligned tail read brings back the rows that were
   * dropped before it. A session the engine no longer knows (a finished run from
   * another window) resolves to nothing and is never asked about again.
   */
  #adoptUnknownSession(sessionId: string): void {
    if (this.#resolvedSessions.has(sessionId)) return
    this.#resolvedSessions.add(sessionId)
    void invoke('agent:threadForSession', sessionId)
      .then((owner) => {
        if (!owner) return
        if (this.cache.conversationForSession(sessionId)) return
        this.cache.setSessionId(owner.projectId, owner.threadId, sessionId)
        this.refreshTail(owner.projectId, owner.threadId)
      })
      .catch(() => {
        // Best effort. The next mount re-reads the mirror either way.
      })
  }

  /**
   * Whether a run-ending status names a turn this window has already replaced.
   *
   * A turn dispatched here is busy before any live session states it: binding a
   * harness session, releasing the one a provider or harness switch orphaned,
   * and spawning the new runtime all happen first. A retry on a replaced account
   * is the worst of them, because the run it replaces is still dying: its
   * harness session emits `idle`, `waiting`, or `error` after the retry has
   * already been dispatched, and settling on that event is what made a retried
   * thread read working, then done for a minute, then working again once the new
   * harness finally reported. The persisted row already refuses to settle an
   * unconfirmed dispatch (see `app-ipc-subscriptions`); this is the same rule on
   * the event stream, so the two cannot disagree about who owns the status.
   *
   * Only a live `working` state, a terminal row, or the bounded confirmation
   * window ending may settle the turn.
   */
  #replacedTurnOutranks(projectId: string, threadId: string, type: AgentEvent['type']): boolean {
    if (!agentRuns.isAwaitingDispatch(projectId, threadId)) return false
    logRendererDev(
      `Run state: kept a dispatched turn busy through ${JSON.stringify({
        projectId,
        threadId,
        event: type
      })}`
    )
    return true
  }

  /** Apply a streaming part update to the cached messages. */
  upsertPart(projectId: string, threadId: string, sessionId: string, part: AgentPart): void {
    if (!this.cache.matchesSession(projectId, threadId, sessionId)) return
    this.cache.flushReveal(threadKey(projectId, threadId))
    const entry = this.cache.entry(projectId, threadId)
    const msgId = part.messageID
    const msgIndex = entry.messages.findLastIndex((message) => message.id === msgId)

    if (msgIndex === -1) {
      // If the part's text matches the last user's message, it's an echo from
      // the server, skip it to prevent a duplicate assistant message.
      if (part.type === 'text') {
        const lastUser = [...entry.messages].reverse().find((m) => m.role === 'user')
        if (lastUser && messageText(lastUser) === part.text) return
      }
      // A tool may emit the turn's first assistant row after a steer was held.
      // That work still precedes the held prompt, including after reconciliation.
      const heldIndex = entry.messages.findIndex((message) => entry.heldSteerIds.has(message.id))
      const heldMessage = entry.messages[heldIndex]
      const newMsg: AgentMessage = {
        id: msgId,
        role: 'assistant',
        parts: [part],
        createdAt: heldMessage ? Math.min(Date.now(), heldMessage.createdAt - 1) : Date.now()
      }
      entry.messages = heldMessage
        ? [...entry.messages.slice(0, heldIndex), newMsg, ...entry.messages.slice(heldIndex)]
        : [...entry.messages, newMsg]
    } else {
      const msg = entry.messages[msgIndex]
      // Providers overwhelmingly update the active tail part. Search backward
      // so a long-running trace stays constant-time in the common case.
      const partIndex = msg.parts.findLastIndex((candidate) => candidate.id === part.id)
      if (partIndex === -1) {
        msg.parts = [...msg.parts, part]
      } else {
        // A snapshot shorter than what already streamed must never wipe the
        // streamed text (see mergeStreamedPart).
        msg.parts[partIndex] = mergeStreamedPart(msg.parts[partIndex], part)
      }
      entry.messages = [...entry.messages]
      // Appending a part changes the transcript's shape; replacing an existing
      // one only changes content, so the turn index can be reused.
      this.cache.notifyStreaming(projectId, threadId, partIndex === -1)
      return
    }
    // `msgIndex === -1`: a brand-new assistant row. That is a shape change,
    // unlike a text echo, which returned above without publishing anything.
    this.cache.notifyStreaming(projectId, threadId, true)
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
    if (!this.cache.matchesSession(projectId, threadId, sessionId)) return
    this.cache.flushReveal(threadKey(projectId, threadId))
    const entry = this.cache.entry(projectId, threadId)
    const msg = entry.messages.findLast((message) => message.id === messageId)
    if (!msg) return
    const partIndex = msg.parts.findLastIndex((candidate) => candidate.id === partId)
    if (partIndex === -1) return
    const updated = appendPartDelta(msg.parts[partIndex], field, delta)
    // A delta for a field this fold does not own (tool arguments, for one)
    // leaves the part untouched; skip the re-render entirely.
    if (updated === msg.parts[partIndex]) return
    msg.parts[partIndex] = updated
    // notifyStreaming republishes this thread once per frame. Keep the live
    // message-array reference stable so token-sized deltas don't copy the full
    // transcript each time one arrives.
    this.cache.notifyStreaming(projectId, threadId)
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
    if (!this.cache.matchesSession(projectId, threadId, sessionId)) return
    this.cache.flushReveal(threadKey(projectId, threadId))
    const entry = this.cache.entry(projectId, threadId)
    const doneMsg = entry.messages.find((m) => m.id === messageId)
    if (!doneMsg) return
    const now = Date.now()
    doneMsg.completedAt = now
    doneMsg.error = error
    if (tokens) doneMsg.tokens = tokens
    if (contextWindow !== undefined) doneMsg.contextWindow = contextWindow
    if (contextUsed !== undefined) doneMsg.contextUsed = contextUsed
    if (contextEstimated !== undefined) doneMsg.contextEstimated = contextEstimated
    if (rateLimits) doneMsg.rateLimits = rateLimits
    if (credits) doneMsg.credits = credits
    if (bankedResets) doneMsg.bankedResets = bankedResets
    // Provenance the engine stamped on the event. This row was created from a
    // streamed part, which carries none of its own, and the persisted mirror
    // only reaches the cache once the turn has ended.
    if (harnessId !== undefined) doneMsg.harnessId = harnessId
    if (providerId !== undefined) doneMsg.providerId = providerId
    if (compaction) {
      doneMsg.parts = doneMsg.parts.map((part): AgentPart =>
        part.type === 'text'
          ? {
              type: 'compaction-summary',
              id: part.id,
              messageID: part.messageID,
              text: part.text
            }
          : part
      )
    }
    for (const part of doneMsg.parts) {
      if (part.type === 'reasoning' && !part.time?.end) {
        part.time = { ...part.time, end: now }
      }
      // A tool still marked running when its message completes is finished by
      // definition, freeze its duration so the card stops counting while the
      // agent moves on to later tool calls.
      if (part.type === 'tool' && part.state.status === 'running' && !part.state.time?.end) {
        part.state.status = 'completed'
        part.state.time = { start: part.state.time?.start ?? now, end: now }
      }
      if (
        part.type === 'subagent' &&
        part.activity.status === 'running' &&
        !part.activity.time?.end
      ) {
        // A background worker outlives the tool call that spawned it, so the
        // parent message completing says nothing about it: its own settle
        // record closes the card. A failed message is the exception, because
        // nothing will ever settle a worker whose run just died.
        if (part.activity.background && !error) continue
        part.activity.status = 'completed'
        part.activity.time = { start: part.activity.time?.start ?? now, end: now }
      }
    }
    entry.messages = [...entry.messages]
    // `completedAt` feeds the turn index (durations, turn completion) and the
    // history list, so a completion is a structural change.
    this.cache.notifyStreaming(projectId, threadId, true)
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
    sessionCostUsd?: number,
    rateLimits?: AgentMessage['rateLimits'],
    credits?: AgentMessage['credits'],
    bankedResets?: AgentMessage['bankedResets'],
    harnessId?: string,
    providerId?: string
  ): void {
    if (!this.cache.matchesSession(projectId, threadId, sessionId)) return
    this.cache.flushReveal(threadKey(projectId, threadId))
    const entry = this.cache.entry(projectId, threadId)
    const message = entry.messages.find((candidate) => candidate.id === messageId)
    if (!message) return
    if (tokens) message.tokens = tokens
    if (contextWindow !== undefined) message.contextWindow = contextWindow
    if (contextUsed !== undefined) message.contextUsed = contextUsed
    if (contextEstimated !== undefined) message.contextEstimated = contextEstimated
    // `usage.updated.cost` is the session's cumulative spend, not this
    // response's own cost; keep it off `cost` so per-message cost stays
    // summable.
    if (sessionCostUsd !== undefined) message.sessionCostUsd = sessionCostUsd
    if (rateLimits) message.rateLimits = rateLimits
    if (credits) message.credits = credits
    if (bankedResets) message.bankedResets = bankedResets
    if (harnessId !== undefined) message.harnessId = harnessId
    if (providerId !== undefined) message.providerId = providerId
    entry.messages = [...entry.messages]
    // Usage telemetry moves no boundary the transcript index records, so it
    // stays on the content revision.
    this.cache.notifyStreaming(projectId, threadId)
  }

  /** Apply Brainstorm lifecycle events by thread identity so navigation never drops them. */
  #applyBrainstormTrace(projectId: string, threadId: string, update: BrainstormTraceUpdate): void {
    if (update.type === 'refresh.started') {
      agentRuns.setBackgroundBusy(
        projectId,
        threadId,
        'brainstorm_report',
        update.startedAt,
        update.phase ? { phase: update.phase, version: update.version } : undefined
      )
      return
    }
    if (update.type === 'refresh.completed') {
      agentRuns.completeBackground(projectId, threadId, 'brainstorm_report')
      return
    }
    if (update.type === 'refresh.failed') {
      // A failed post-turn refresh must clear the background busy state (no
      // 'refresh.completed' will arrive) and surface the failure like any
      // other terminal run issue instead of silently dropping the version.
      agentRuns.completeBackground(projectId, threadId, 'brainstorm_report')
      this.cache.setRunIssue(projectId, threadId, {
        kind: 'unknown',
        message: update.error,
        harnessId: update.harnessId,
        retryable: true
      })
      return
    }
    if (update.type === 'started' || update.type === 'completed') {
      this.cache.mergePage(projectId, threadId, update.messages)
      if (update.type === 'started') {
        agentRuns.setBusy(
          projectId,
          threadId,
          true,
          this.cache.latestUserMessageId(projectId, threadId)
        )
      } else {
        agentRuns.setIdle(projectId, threadId)
      }
      return
    }

    const entry = this.cache.entry(projectId, threadId)
    // Brainstorm trace parts stream exactly like the main agent stream, so they
    // go through the same in-place mutation and 16 ms publish batching. Routing
    // each one through `mergePage` rebuilt a record of every cached message and
    // re-sorted the whole transcript once per streamed chunk.
    const msgIndex = entry.messages.findLastIndex((candidate) => candidate.id === update.messageId)
    if (msgIndex === -1) return
    const message = entry.messages[msgIndex]
    if (update.type === 'part.updated') {
      const partIndex = message.parts.findLastIndex((part) => part.id === update.part.id)
      if (partIndex === -1) message.parts = [...message.parts, update.part]
      else message.parts[partIndex] = mergeStreamedPart(message.parts[partIndex], update.part)
      entry.messages = [...entry.messages]
      this.cache.notifyStreaming(projectId, threadId, partIndex === -1)
      return
    }
    const partIndex = message.parts.findLastIndex((part) => part.id === update.partId)
    if (partIndex === -1) return
    const updated = appendPartDelta(message.parts[partIndex], update.field, update.delta)
    // A delta for a field this fold does not own leaves the part untouched;
    // skip the re-render entirely.
    if (updated === message.parts[partIndex]) return
    message.parts[partIndex] = updated
    entry.messages = [...entry.messages]
    this.cache.notifyStreaming(projectId, threadId)
  }

  /**
   * Apply a stream event another CodeInOven instance produced for a shared
   * thread.
   *
   * Same cache and same run-state path as local streaming, because it is the
   * same event: the process that owns the harness process forwards the
   * observations of its run, and this window renders them instead of watching a
   * transcript that only advances when the mirror is next re-read.
   *
   * Binding the session from the payload is what lets the first frames of a turn
   * land: the shared thread row that carries the binding reaches this window a
   * moment after the stream starts, so a window that trusted only its own
   * bindings would drop the beginning of every foreign turn.
   */
  handleRemote(payload: RemoteAgentEventPayload): void {
    const { projectId, threadId, event } = payload
    if (projectId && threadId && 'sessionId' in event) {
      if (!this.cache.conversationForSession(event.sessionId)) {
        this.cache.setSessionId(projectId, threadId, event.sessionId)
      }
    }
    this.handle(event)
  }

  handle(event: AgentEvent): void {
    // The row's wait mark is tracked before the freeze guard below, because a
    // frozen transcript is a rendering cost decision, not a status blackout.
    this.#trackWaitEvent(event)
    // A frozen transcript is not fed. The thread's row still arrives through
    // `thread:updated`, so its badge and place in the sidebar stay true, and its
    // transcript is re-read the moment it is opened again. Streaming into a
    // snapshot would buy nothing a person can see and would pay for every delta
    // of a run — which is exactly the background work the slot exists to stop.
    if (
      'projectId' in event &&
      'threadId' in event &&
      typeof event.projectId === 'string' &&
      typeof event.threadId === 'string' &&
      this.cache.isFrozen(event.projectId, event.threadId)
    ) {
      return
    }
    if (event.type === 'artifact.rendered') {
      this.cache.mergePage(event.projectId, event.threadId, [event.message])
      return
    }
    if (event.type === 'brainstorm.trace') {
      this.#applyBrainstormTrace(event.projectId, event.threadId, event.update)
      return
    }
    if (!('sessionId' in event)) return
    // A temporary chat's isolated session coming up, bind it so the shared
    // pipeline routes streaming events to the side chat like any thread.
    if (event.type === 'temporary-chat.started') {
      this.cache.setSessionId(event.projectId, event.temporaryChatId, event.sessionId)
      return
    }
    const target = this.cache.conversationForSession(event.sessionId)
    if (!target) {
      // A session this window has no binding for: its whole turn would stream
      // past unseen, which is how a thread paused on a question came back with
      // its prompt and no working trace. Ask who owns the session, bind it, and
      // re-read the mirror so the work that streamed while it was unroutable is
      // on screen rather than waiting for the reader to reopen the thread.
      this.#adoptUnknownSession(event.sessionId)
      return
    }
    const { projectId, conversationId: threadId } = target

    // Live streaming activity is authoritative evidence the agent is still
    // working. A stray idle/status snapshot between activity blips must never
    // leave the thread idle, and fold its working trace, while parts keep
    // streaming (the definitive session.idle that ends the turn clears it).
    //
    // A terminal sub-agent card patch is the exception: it closes a worker that
    // already ended (completed, failed, or stopped by the user), so treating it
    // as activity would flip the row back to "working" right after the stop.
    const terminalSubagentPatch =
      event.type === 'message.part.updated' &&
      event.part.type === 'subagent' &&
      subagentStatusIsTerminal(event.part.activity.status)
    if (
      !terminalSubagentPatch &&
      (event.type === 'message.part.updated' || event.type === 'message.part.delta')
    ) {
      this.cache.setRunIssue(projectId, threadId, null)
      agentRuns.setBusy(
        projectId,
        threadId,
        true,
        this.cache.latestUserMessageId(projectId, threadId)
      )
    }

    switch (event.type) {
      case 'steer.held':
      case 'steer.delivered':
      case 'steer.released':
      case 'steer.discarded': {
        const entry = this.cache.entry(projectId, threadId)
        if (event.type === 'steer.held') {
          entry.heldSteerIds.add(event.userMessageId)
        } else {
          entry.heldSteerIds.delete(event.userMessageId)
          if (event.type === 'steer.discarded') {
            // The steer never reached the harness, remove the optimistic
            // message so the conversation looks untouched.
            entry.messages = entry.messages.filter((message) => message.id !== event.userMessageId)
          } else if (event.type === 'steer.delivered' && agentRuns.isBusy(projectId, threadId)) {
            // The steer reached the harness and now opens its own turn, so
            // the live working trace moves under it.
            agentRuns.setBusy(projectId, threadId, true, event.userMessageId)
          }
        }
        this.cache.notify(projectId, threadId)
        break
      }
      case 'steer.merged': {
        // The earlier message was folded into this one: the row now says both
        // texts. A thread's steer is confirmed by the invoke's own message, so
        // this only matters where no confirmation comes back (a side chat).
        const entry = this.cache.entry(projectId, threadId)
        const message = entry.messages.find((candidate) => candidate.id === event.userMessageId)
        if (!message) break
        let changed = false
        for (const part of message.parts) {
          if (part.type !== 'text') continue
          part.text = event.text
          changed = true
          break
        }
        if (changed) this.cache.notify(projectId, threadId)
        break
      }
      case 'message.part.updated':
        this.upsertPart(projectId, threadId, event.sessionId, event.part)
        break
      case 'message.part.delta':
        this.applyDelta(
          projectId,
          threadId,
          event.sessionId,
          event.messageId,
          event.partId,
          event.field,
          event.delta
        )
        break
      case 'message.completed':
        this.markCompleted(
          projectId,
          threadId,
          event.sessionId,
          event.messageId,
          event.error,
          event.compaction,
          event.tokens,
          event.contextWindow,
          event.contextUsed,
          event.contextEstimated,
          event.rateLimits,
          event.credits,
          event.bankedResets,
          event.harnessId,
          event.providerId
        )
        break
      case 'usage.updated':
        this.updateUsage(
          projectId,
          threadId,
          event.sessionId,
          event.messageId,
          event.tokens,
          event.contextWindow,
          event.contextUsed,
          event.contextEstimated,
          event.cost,
          event.rateLimits,
          event.credits,
          event.bankedResets,
          event.harnessId,
          event.providerId
        )
        break
      case 'session.status': {
        // A status naming the run this window just replaced decides nothing
        // here; see #replacedTurnOutranks. A live 'working' state is exempt
        // because it is the confirmation the dispatch was waiting for.
        const replacedTurn =
          event.status.state !== 'working' &&
          this.#replacedTurnOutranks(projectId, threadId, event.type)
        if (event.status.state === 'working') {
          this.cache.setRunIssue(projectId, threadId, null)
          agentRuns.setBusy(
            projectId,
            threadId,
            true,
            this.cache.latestUserMessageId(projectId, threadId)
          )
          // A live run has no pending retry left; clear the deadline after the
          // run is established so a resumed retry starts a fresh clock.
          agentRuns.setRetryAt(projectId, threadId, null)
        } else if (replacedTurn) {
          break
        } else if (event.status.state === 'waiting') {
          // Parked on a provider wait (a reset window, or a connection the
          // device lost). Nothing is being produced, so the conversation must
          // show the waiting card rather than a live trace with no steps; the
          // deadline stays on the entry for the auto-retry that follows.
          this.cache.setRunIssue(projectId, threadId, null)
          this.cache.setWaitingIssue(projectId, threadId, event.status.issue)
          agentRuns.setWaiting(projectId, threadId, event.status.issue.retryAt ?? null)
        } else if (event.status.state === 'idle') {
          this.cache.setWaitingIssue(projectId, threadId, null)
          agentRuns.setRetryAt(projectId, threadId, null)
          agentRuns.completeSession(projectId, threadId)
        }
        break
      }
      case 'session.idle':
        if (!this.#replacedTurnOutranks(projectId, threadId, event.type)) {
          agentRuns.completeSession(projectId, threadId)
        }
        break
      case 'session.error':
        if (this.#replacedTurnOutranks(projectId, threadId, event.type)) break
        agentRuns.setIdle(projectId, threadId)
        this.cache.setRunIssue(
          projectId,
          threadId,
          event.issue ?? {
            kind: 'unknown',
            message: event.error ?? 'The agent stopped with an unknown error.',
            rawError: event.error,
            harnessId: 'unknown',
            retryable: true
          }
        )
        break
    }
  }
}
