import type { PermissionReply } from './common'
import type {
  ImageDescriptorErrorRequest,
  ImageDescriptorReplyAction,
  PermissionRequest,
  ProviderCatalog
} from './agent'
import type {
  AgentBankedResets,
  AgentRateLimitWindow,
  AgentTokenUsage,
  AgentUsageCredits,
  NormalizedUsage
} from './usage'
import type {
  AgentMessage,
  AgentPart,
  AgentQuestion,
  AgentQuestionResolution
} from './agent-message'
import type { TokenUsageScope } from '../usage-rate'

/** Provider-neutral categories that let the UI offer an appropriate action. */
export type AgentProviderIssueKind =
  | 'rate_limit'
  | 'quota'
  | 'authentication'
  | 'billing'
  | 'provider_unavailable'
  | 'network'
  | 'unknown'

/** A structured provider or harness interruption surfaced by every driver. */
export interface AgentProviderIssue {
  kind: AgentProviderIssueKind
  message: string
  /** Original exception message for developer diagnostics; never includes the stack trace. */
  rawError?: string
  harnessId: string
  retryable: boolean
  retryAt?: number
  /** App admission deadline, including the provider reset buffer. */
  autoResumeAt?: number
  /**
   * True when `retryAt` is the app's own rate-limit cooldown rather than a
   * provider-reported reset, so the card can name it a cooldown countdown.
   */
  retryCooldown?: boolean
  attempt?: number
  statusCode?: number
}

/**
 * One piece of preparation the app performs on a remote Oven before the harness
 * can stream: installing the harness, installing git, cloning the checkout.
 *
 * They are independent of each other and run at the same time, so a turn reports
 * a list of these rather than a single label: the reader has to be able to see
 * which one is still working when one of them is slower than the others.
 */
export interface OvenPrepareStep {
  /** Stable across updates, so a row is replaced rather than appended. */
  id: 'harness' | 'git' | 'checkout'
  label: string
  status: 'waiting' | 'running' | 'done' | 'failed'
  /** What the step is doing right now, or why it failed. */
  detail?: string
  /** Epoch milliseconds, so a step can show its own elapsed time. */
  startedAt?: number
  endedAt?: number
}

/**
 * Provider-neutral session lifecycle state.
 *
 * Drivers must emit `session.status` when a provider pauses and schedules a
 * retry so consumers never have to infer a stalled run from missing output.
 */
export type AgentSessionStatus =
  | {
      state: 'working'
      /** Authoritative start of the owning workflow, preserved across renderer reloads. */
      startedAt?: number
      /** Human-readable progress from an internal coordinator-owned worker. */
      activity?: {
        kind: 'spec_generation'
        label: string
        attempt: number
        maxAttempts: number
        updatedAt: number
      }
      /**
       * Transient note for preparation the app itself performs before the
       * harness streams: preparing a remote checkout, cloning a repository, or
       * synchronizing an account on an Oven. Cleared by the next status that
       * carries no note.
       */
      note?: string
      /**
       * The parallel preparation steps behind that note, when the app is doing
       * more than one thing on the Oven at once. Cleared with it.
       */
      steps?: OvenPrepareStep[]
    }
  | { state: 'idle' }
  | { state: 'waiting'; issue: AgentProviderIssue }
  | { state: 'error'; issue: AgentProviderIssue }

export type BrainstormTraceUpdate =
  | { type: 'started'; messages: AgentMessage[] }
  | { type: 'part.updated'; messageId: string; part: AgentPart }
  | { type: 'part.delta'; messageId: string; partId: string; field: string; delta: string }
  | { type: 'completed'; messages: AgentMessage[] }
  | { type: 'refresh.started'; startedAt: number; phase?: 'create' | 'refresh'; version?: number }
  | { type: 'refresh.completed' }
  | { type: 'refresh.failed'; error: string; harnessId: string }

export type SpecGenerationTraceUpdate =
  | { type: 'started'; startedAt: number }
  | { type: 'part.updated'; part: AgentPart }
  | { type: 'part.delta'; partId: string; field: string; delta: string }
  | { type: 'completed' }

/** Live trace of an isolated offshoot run (shares the spec trace shape). */
export type AssignmentGenerationTraceUpdate = SpecGenerationTraceUpdate

export type AgentEvent =
  | {
      type: 'artifact.rendered'
      sessionId: string
      projectId: string
      threadId: string
      message: AgentMessage
    }
  | { type: 'message.part.updated'; sessionId: string; part: AgentPart }
  | {
      type: 'checkpoint.updated'
      sessionId: string
      projectId: string
      threadId: string
      checkpointId: string
    }
  | {
      type: 'checkpoint.liveUpdated'
      sessionId: string
      projectId: string
      threadId: string
    }
  | {
      type: 'thread.error'
      sessionId: string
      projectId: string
      threadId: string
      issue: AgentProviderIssue
    }
  | {
      type: 'message.part.delta'
      sessionId: string
      messageId: string
      partId: string
      field: string
      delta: string
    }
  | {
      type: 'message.completed'
      sessionId: string
      messageId: string
      error?: string
      /** Full diagnostic detail (stderr tail, stack trace) kept out of the
       *  beautified `error` message; shown only in the Raw Error view. */
      rawError?: string
      issue?: AgentProviderIssue
      /** Structured result captured before a provider history read is required. */
      structuredOutput?: unknown
      /** Provider-reported generated tokens for the message so far. */
      tokens?: AgentTokenUsage
      /**
       * What the reported count covers (see `HarnessCapabilities.tokenUsageScope`),
       * stamped by the engine from the owning driver. Defaults to a per-message
       * count when a harness does not declare one.
       */
      tokenUsageScope?: TokenUsageScope
      normalizedUsage?: NormalizedUsage
      /** Harness that owns the session, stamped by the engine. A live streamed
       *  row carries no provenance of its own, so this is what lets usage
       *  consumers attribute it before the persisted mirror catches up. */
      harnessId?: string
      /** Provider the turn was dispatched with, stamped alongside `harnessId`. */
      providerId?: string
      /** Effective model context window reported when the harness closes the turn. */
      contextWindow?: number
      /** Cumulative tokens currently occupying the model context, when available. */
      contextUsed?: number
      /** True when context occupancy was estimated from the composed request. */
      contextEstimated?: boolean
      /** Account quota windows reported after the harness refreshes usage. */
      rateLimits?: AgentRateLimitWindow[]
      /** Prepaid-credit balance reported alongside quota windows. */
      credits?: AgentUsageCredits
      /** Banked rate-limit resets available to redeem (currently Codex-only). */
      bankedResets?: AgentBankedResets
      /** The completed assistant message summarizes a compaction and is trace-only. */
      compaction?: boolean
      /** Driver-internal silent-continue marker; stripped before broadcast. */
      silentContinue?: AgentSilentContinueMarker
    }
  | {
      type: 'usage.updated'
      sessionId: string
      messageId: string
      /** Harness that owns the session, stamped by the engine. */
      harnessId?: string
      /** Provider the turn was dispatched with, stamped alongside `harnessId`. */
      providerId?: string
      tokens?: AgentTokenUsage
      /** What the reported count covers; see `message.completed.tokenUsageScope`. */
      tokenUsageScope?: TokenUsageScope
      normalizedUsage?: NormalizedUsage
      contextWindow?: number
      contextUsed?: number
      contextEstimated?: boolean
      /** Cumulative spend of the whole harness session, not this message's own
       *  cost. Stored on the message as `sessionCostUsd`. */
      cost?: number
      rateLimits?: AgentRateLimitWindow[]
      credits?: AgentUsageCredits
      /** Banked rate-limit resets available to redeem (currently Codex-only). */
      bankedResets?: AgentBankedResets
    }
  | { type: 'session.status'; sessionId: string; status: AgentSessionStatus }
  | {
      type: 'session.checkpoint_request'
      sessionId: string
      reason: string
      tokensBefore?: number
    }
  | { type: 'session.idle'; sessionId: string }
  | {
      type: 'session.error'
      sessionId: string
      error?: string
      /** Full diagnostic detail (stderr tail, stack trace) kept out of the
       *  beautified `error` message; shown only in the Raw Error view. */
      rawError?: string
      issue?: AgentProviderIssue
    }
  | {
      type: 'permission.asked'
      sessionId: string
      permission: PermissionRequest
    }
  | {
      type: 'permission.replied'
      sessionId: string
      requestId: string
      reply: PermissionReply
    }
  | {
      type: 'permission.updated'
      sessionId: string
      requestId: string
      /** The card's current deadline; absent while the countdown is held. */
      expiresAt?: number
    }
  | {
      type: 'question.asked'
      sessionId: string
      requestId: string
      questions: AgentQuestion[]
      tool?: { messageID: string; callID: string }
      metadata?: Record<string, unknown>
    }
  | {
      type: 'question.updated'
      sessionId: string
      requestId: string
    }
  | {
      type: 'question.resolved'
      sessionId: string
      requestId: string
      resolution: AgentQuestionResolution
      answers?: string[][]
    }
  | {
      type: 'brainstorm.ready'
      sessionId: string
      projectId: string
      threadId: string
      brainstormId: string
      version: number
    }
  | {
      type: 'prd.ready'
      sessionId: string
      projectId: string
      threadId: string
      prdId: string
      version: number
    }
  | {
      type: 'assignment.ready'
      sessionId: string
      projectId: string
      threadId: string
      assignmentId: string
      version: number
    }
  | {
      type: 'assignment.failed'
      sessionId: string
      projectId: string
      threadId: string
      error: string
    }
  | {
      type: 'brainstorm.trace'
      sessionId: string
      projectId: string
      threadId: string
      update: BrainstormTraceUpdate
    }
  | {
      type: 'spec.trace'
      sessionId: string
      projectId: string
      threadId: string
      update: SpecGenerationTraceUpdate
    }
  | {
      type: 'assignment.trace'
      sessionId: string
      projectId: string
      threadId: string
      update: AssignmentGenerationTraceUpdate
    }
  | {
      type: 'spec.ready'
      sessionId: string
      projectId: string
      threadId: string
      specId: string
      version: number
    }
  | {
      type: 'temporary-chat.started'
      sessionId: string
      temporaryChatId: string
      projectId: string
    }
  | {
      type: 'catalog.updated'
      harnessId: string
    }
  | {
      type: 'providerCatalog.updated'
      projectId: string
      catalogs: ProviderCatalog[]
    }
  | {
      type: 'imageDescriptor.error'
      sessionId: string
      projectId: string
      threadId: string
      request: ImageDescriptorErrorRequest
    }
  | {
      type: 'imageDescriptor.resolved'
      sessionId: string
      projectId: string
      threadId: string
      requestId: string
      action: ImageDescriptorReplyAction
    }
  | {
      /** A steered message is held by the chat engine until the harness's
       *  in-flight tool call ends; it has not reached the harness yet. */
      type: 'steer.held'
      sessionId: string
      userMessageId: string
    }
  | {
      /** A held steer was delivered to the harness (undo window closed). */
      type: 'steer.delivered'
      sessionId: string
      userMessageId: string
    }
  | {
      /** A held steer was released without reaching the harness (a stop, a
       *  teardown, or a driver reset) and kept in the transcript. The undo
       *  window is closed, but the user's message is never deleted. */
      type: 'steer.released'
      sessionId: string
      userMessageId: string
    }
  | {
      /** A held steer was discarded by the user; the harness never saw it. */
      type: 'steer.discarded'
      sessionId: string
      userMessageId: string
    }
  | {
      /** A second steer arrived while an earlier one was still held, so the
       *  earlier message was folded into the newer one. `userMessageId` is the
       *  surviving row and `text` is what it now says. */
      type: 'steer.merged'
      sessionId: string
      userMessageId: string
      text: string
    }

/**
 * Agent events that are tied to a running session. Catalog events are app-level
 * and never belong to a session, so session-scoped handlers can rely on
 * `sessionId` being present.
 */
export type SessionAgentEvent = Exclude<
  AgentEvent,
  { type: 'catalog.updated' } | { type: 'providerCatalog.updated' }
>

/**
 * A render-only agent event another CodeInOven instance produced for a shared
 * thread.
 *
 * Two instances share one thread table and mirror, while each process receives
 * only its own harness stream. The owning process therefore forwards the
 * observations of a run (streamed parts, session lifecycle, telemetry) over the
 * cross-instance bus, and the conversation they name is what lets a sibling
 * window render them exactly as the owning window does. `projectId`/`threadId`
 * are empty when the sending process could not resolve the session's
 * conversation, in which case a window that already bound the session still
 * renders the event.
 *
 * Actionable events never appear here: only the process that owns the harness
 * process can answer a permission or a question.
 */
export interface RemoteAgentEventPayload {
  projectId: string
  threadId: string
  event: AgentEvent
  /** Process that produced the event, for logging and echo rejection. */
  from: number
  /** Monotonic per publisher, so a frame delivered twice is applied once. */
  seq: number
}

/**
 * Driver-internal marker on a `message.completed` event: the turn hit a
 * recoverable finish-reason flake and the driver intends to silently continue
 * instead of surfacing the error. Never broadcast to renderers   drivers strip
 * it before emitting events to the engine.
 */
export interface AgentSilentContinueMarker {
  /** The original provider error text, kept for diagnostics when retries cap out. */
  error: string
}
