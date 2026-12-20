import type { AgentEvent } from '../../../lib/types'
import type { AgentEventCallback, AgentProcessObserver } from '../driver.interface'
import { narrationActionLabel, toolInputActionLabel } from '../../../lib/tool-action-label'
import { Logger } from '../../system/logger'
import {
  parseOpenCodeV2SseFrame,
  splitOpenCodeV2SseBuffer,
  type OpenCodeV2SseEvent
} from '../../opencode-v2/opencode-v2-client'
import type { OpenCodeV2BackgroundWork } from '../opencode-v2/v2-background-work'
import {
  eventSessionId,
  mapOpenCodeV2Event,
  opencodeBackgroundReport,
  type OpenCodeV2EventContext
} from '../opencode-v2/v2-events'
import { isOpenCodeV2AbortError, openCodeV2Issue } from '../opencode-v2/v2-issues'
import { recordValue, stringValue } from '../opencode-v2/v2-values'
import { SSE_RECONNECT_MS } from './opencode-v2-driver-constants'
import { isConnectionRefused } from './opencode-v2-driver-connection'
import type { ServerHandle } from './opencode-v2-driver-types'

/** State and operations the event-stream unit reaches on its owning driver. */
export interface OpenCodeV2DriverEventsHost {
  readonly assistantMessages: Map<string, string>
  readonly toolNames: Map<string, Map<string, string>>
  readonly callLabels: Map<string, Map<string, string>>
  readonly narrations: Map<string, string>
  readonly stepErrors: Map<string, unknown>
  readonly pendingRequests: Map<string, string>
  readonly compactionMessages: Map<string, string>
  readonly backgroundWork: OpenCodeV2BackgroundWork
  readonly processObserver: AgentProcessObserver | null
  readonly activeSessions: Map<string, string>
  readonly auxiliarySessions: Set<string>
  readonly eventCallback: AgentEventCallback | null
  failServer(handle: ServerHandle, reason: string): void
  noteServerTraffic(port: number): void
  noteSessionActivity(sessionId: string | undefined): void
  isSessionLive(sessionId: string): boolean
}

/** OpenCode V2 event stream: subscription, interpretation and forwarding. */
export class OpenCodeV2DriverEvents {
  constructor(private readonly host: OpenCodeV2DriverEventsHost) {}

  // ─── Event stream ─────────────────────────────────────────────────────────

  /** Subscribe to the server's SSE bus and forward events, reconnecting on drops. */
  subscribeEvents(handle: ServerHandle, signal: AbortSignal = handle.abortController.signal): void {
    void (async () => {
      while (!signal.aborted) {
        try {
          const response = await handle.client.request('/api/event', {
            accept: 'text/event-stream',
            // A long-lived stream carries its own liveness: the request timeout
            // is disabled rather than set, so a large value can never overflow
            // into an immediate abort.
            timeoutMs: 0,
            signal
          })
          if (!response.ok || !response.body) {
            this.host.failServer(
              handle,
              `OpenCode V2 event stream became unavailable (HTTP ${response.status})`
            )
            break
          }
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (done || signal.aborted) break
            // A streaming turn issues no HTTP requests of its own, so incoming
            // frames are its heartbeat against the idle reaper.
            this.host.noteServerTraffic(handle.port)
            buffer += decoder.decode(value, { stream: true })
            const { frames, rest } = splitOpenCodeV2SseBuffer(buffer)
            buffer = rest
            for (const frame of frames) {
              const event = parseOpenCodeV2SseFrame(frame)
              if (event) this.routeEvent(event)
            }
          }
        } catch (error) {
          if (signal.aborted) break
          if (isConnectionRefused(error)) {
            this.host.failServer(handle, 'OpenCode stopped accepting event stream connections')
            break
          }
          Logger.dev('OpenCode V2 SSE connection dropped, reconnecting:', error)
          await new Promise((resolve) => setTimeout(resolve, SSE_RECONNECT_MS))
        }
      }
    })()
  }

  /** Record what an event teaches the driver, then forward what it maps to. */
  routeEvent(event: OpenCodeV2SseEvent): void {
    const sessionId = eventSessionId(event)
    const assistantMessageId = stringValue(event.data['assistantMessageID'])
    if (sessionId && assistantMessageId)
      this.host.assistantMessages.set(sessionId, assistantMessageId)
    switch (event.type) {
      case 'session.text.ended': {
        // The block the model just finished is the lead-in to whatever it calls
        // next. Keep only the label it yields, so a text that says nothing about
        // an action consumes the previous one instead of reusing it.
        if (sessionId) {
          const label = narrationActionLabel(stringValue(event.data['text']))
          if (label) this.host.narrations.set(sessionId, label)
          else this.host.narrations.delete(sessionId)
        }
        break
      }
      case 'session.tool.input.started': {
        const callId = stringValue(event.data['id'])
        const name = stringValue(event.data['name'])
        if (sessionId && callId && name) {
          const names = this.host.toolNames.get(sessionId) ?? new Map<string, string>()
          names.set(callId, name)
          this.host.toolNames.set(sessionId, names)
        }
        break
      }
      case 'session.step.ended':
      case 'session.step.failed':
        if (sessionId) {
          if (event.type === 'session.step.failed') {
            this.host.stepErrors.set(sessionId, event.data['error'])
          }
          // A lead-in introduces the calls of the step it was written in. Keeping
          // it past that step made every later row of the turn repeat one sentence.
          this.host.narrations.delete(sessionId)
        }
        break
      case 'permission.asked': {
        const requestId = stringValue(event.data['id'])
        if (requestId && sessionId) this.host.pendingRequests.set(requestId, sessionId)
        break
      }
      case 'permission.replied': {
        const requestId = stringValue(event.data['requestID'])
        if (requestId) this.host.pendingRequests.delete(requestId)
        break
      }
      case 'form.created': {
        const form = recordValue(event.data['form'])
        const formId = stringValue(form?.['id'])
        if (formId && sessionId) this.host.pendingRequests.set(formId, sessionId)
        break
      }
      case 'form.replied':
      case 'form.cancelled': {
        const formId = stringValue(event.data['id'])
        if (formId) this.host.pendingRequests.delete(formId)
        break
      }
      case 'session.compaction.started': {
        const messageId = stringValue(event.data['inputID'])
        if (sessionId && messageId) this.host.compactionMessages.set(sessionId, messageId)
        break
      }
      case 'session.compaction.ended':
        if (sessionId) this.host.compactionMessages.delete(sessionId)
        break
      default:
        break
    }

    if (sessionId) this.host.noteSessionActivity(sessionId)
    if (this.isTerminalExecutionEvent(event.type)) {
      this.finalizeExecution(event, sessionId)
      return
    }

    // The server publishes a background job's completion itself, as a synthetic
    // message that names the job, before it wakes the session. That report is
    // the only exact statement of which job ended, so it settles that one and
    // leaves the commands still running beside it alone.
    const finishedBackgroundJob = opencodeBackgroundReport(event)
    if (finishedBackgroundJob && sessionId) {
      this.host.backgroundWork.settleReported(
        sessionId,
        finishedBackgroundJob,
        this.host.processObserver
      )
    }

    const context: OpenCodeV2EventContext = {
      ...(assistantMessageId ? { assistantMessageId } : {}),
      ...(sessionId && this.host.compactionMessages.has(sessionId)
        ? { compactionMessageId: this.host.compactionMessages.get(sessionId) as string }
        : {}),
      toolNames: this.host.toolNames.get(sessionId)
    }
    for (const mapped of mapOpenCodeV2Event(event, context)) {
      if (mapped.type === 'message.part.updated' && sessionId) {
        this.host.backgroundWork.observePart(sessionId, mapped.part)
        this.host.backgroundWork.watch(
          sessionId,
          this.host.activeSessions.get(sessionId),
          this.host.processObserver
        )
      }
      this.emit(this.withCallLabel(mapped, sessionId))
    }

    // OpenCode resumes a session on its own once the background work that made
    // the model end its turn finishes. The engine hears the wake through the
    // `working` status this event maps to, and a session that was settled starts
    // a turn here with no prompt of ours, because the notification is already in
    // the session. What the wake proves is only that *a* job ended, so the
    // tracker settles just the jobs that are provably done; one still running
    // keeps its row and keeps pinning the server it needs for its own wake.
    if (event.type === 'session.execution.started' && sessionId) {
      // An execution inside a turn this app dispatched is not a wake: those
      // commands are still running and their notification has not arrived yet.
      if (!this.host.isSessionLive(sessionId)) {
        this.host.backgroundWork.wake(sessionId, this.host.processObserver)
      }
    }
  }

  /**
   * Name the call with the intent the model stated before making it.
   *
   * The label is applied to every snapshot of the call, because each V2 event is
   * mapped into a fresh part and only the snapshots that carry it keep the row
   * from falling back to its raw tool name. The lead-in is taken on whichever
   * snapshot of the call arrives first after the model wrote it, so a harness
   * that ends the text block a beat later still labels the call.
   */
  withCallLabel(event: AgentEvent, sessionId: string | undefined): AgentEvent {
    if (event.type !== 'message.part.updated' || event.part.type !== 'tool') return event
    if (event.part.actionLabel) return event
    // A call already labelled keeps that label on every later snapshot. Its
    // progress and success events carry no arguments, so the checks below
    // would skip them and the final row fell back to its tool name.
    const given = sessionId
      ? this.host.callLabels.get(sessionId)?.get(event.part.callID)
      : undefined
    if (given) return { ...event, part: { ...event.part, actionLabel: given } }
    // The call's own description says what it does. Stamping the lead-in first
    // blocked it, so every bash row repeated the sentence before it.
    const input = event.part.state.input ?? {}
    if (toolInputActionLabel(input)) return event
    // Arguments still streaming: wait for them before falling back to prose.
    if (Object.keys(input).length === 0) return event
    const label = this.callLabelFor(sessionId, event.part.callID)
    if (!label) return event
    return { ...event, part: { ...event.part, actionLabel: label } }
  }

  /** The label one call carries: the one it was given, or the model's lead-in. */
  callLabelFor(sessionId: string | undefined, callID: string): string | undefined {
    if (!sessionId) return undefined
    const labels = this.host.callLabels.get(sessionId)
    const given = labels?.get(callID)
    if (given) return given
    const narration = this.host.narrations.get(sessionId)
    if (!narration) return undefined
    const next = labels ?? new Map<string, string>()
    next.set(callID, narration)
    this.host.callLabels.set(sessionId, next)
    // A lead-in introduces one call. Reusing it labelled every call of the step
    // with the same sentence, so the next call falls back to its own name.
    this.host.narrations.delete(sessionId)
    return narration
  }

  /** The three V2 events that end a turn. */
  isTerminalExecutionEvent(type: string): boolean {
    return (
      type === 'session.execution.succeeded' ||
      type === 'session.execution.failed' ||
      type === 'session.execution.interrupted'
    )
  }

  /**
   * Close a turn exactly once.
   *
   * V2's only turn terminal is `session.execution.*`: a step may fail and be
   * retried several times inside one turn, so a `session.step.failed` must never
   * end it. The message-level event carries the failure because the engine
   * treats `message.completed` with an error as the provider failure for that
   * turn (a second `session.error` would report the same failure twice).
   */
  finalizeExecution(event: OpenCodeV2SseEvent, sessionId: string): void {
    if (!sessionId) return
    const messageId = this.host.assistantMessages.get(sessionId)
    const stepError = this.host.stepErrors.get(sessionId)
    this.host.activeSessions.delete(sessionId)
    this.host.assistantMessages.delete(sessionId)
    this.host.stepErrors.delete(sessionId)
    this.host.toolNames.delete(sessionId)
    this.host.compactionMessages.delete(sessionId)
    this.host.callLabels.delete(sessionId)
    this.host.narrations.delete(sessionId)

    if (event.type === 'session.execution.failed') {
      const raw = event.data['error'] ?? stepError
      const issue = openCodeV2Issue(raw, 'The OpenCode V2 session failed')
      if (messageId) {
        this.emit({
          type: 'message.completed',
          sessionId,
          messageId,
          error: issue.message,
          ...(issue.rawError === undefined ? {} : { rawError: issue.rawError }),
          issue
        })
      } else {
        this.emit({
          type: 'session.error',
          sessionId,
          error: issue.message,
          ...(issue.rawError === undefined ? {} : { rawError: issue.rawError }),
          issue
        })
      }
      this.emit({ type: 'session.idle', sessionId })
      return
    }

    // A user interrupt is not a failure: the turn ends with whatever the model
    // produced, and the engine already knows why it stopped.
    if (event.type === 'session.execution.succeeded' && messageId) {
      this.emit({ type: 'message.completed', sessionId, messageId })
    }
    if (
      event.type === 'session.execution.interrupted' &&
      stepError &&
      !isOpenCodeV2AbortError(stepError)
    ) {
      Logger.dev('OpenCode V2 turn interrupted after a step error:', stepError)
    }
    this.emit({ type: 'session.idle', sessionId })
  }

  emit(event: AgentEvent): void {
    if ('sessionId' in event && this.host.auxiliarySessions.has(event.sessionId)) {
      // Auxiliary sessions are private utility work: their completion is read
      // from the isolated transcript so a fast reply cannot race the stream.
      return
    }
    this.host.eventCallback?.(event)
  }
}
