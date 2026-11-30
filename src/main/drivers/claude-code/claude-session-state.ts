import type { AgentQuestion } from '../../../lib/types'

/** Per-session interaction and background-agent lifetime types. */

/**
 * How long a finished turn may keep its process alive for background agents
 * that have stopped producing output, before the turn is ended.
 *
 * After a result the CLI process only lives on because an agent it launched
 * may report back through this same stdin. If that report never comes, the CLI
 * waits on a promise nothing will settle: the thread shows working forever and
 * nothing can end it but a restart. This window is the guard against that stuck
 * turn. It does not fire on a clock alone   a turn with a tool call in flight or
 * a card awaiting the user is working, not stuck   so slow work is never cut.
 */
export const CLAUDE_LINGER_CLOSE_GRACE_MS = 10 * 60_000

/**
 * Ceiling on a finished turn's process when it keeps emitting output but has
 * nothing in flight to show for it.
 *
 * The grace above is pushed out by any stdout record, so a CLI that trickles
 * forwarded sub-agent text forever would never reach it. When this fires the
 * same liveness test decides: live work re-arms the grace, and true idleness
 * ends the turn.
 */
export const CLAUDE_LINGER_MAX_HOLD_MS = 30 * 60_000

export interface ClaudeUsageProbe {
  usageRequestId: string
  contextRequestId: string
  rateLimitsPayload: Record<string, unknown> | null
  rateLimitsResponded: boolean
  contextPayload: Record<string, unknown> | null
  contextResponded: boolean
  timer: ReturnType<typeof setTimeout>
  promise: Promise<Record<string, unknown> | null>
  resolve: (value: Record<string, unknown> | null) => void
}

export interface ClaudeAuthenticationReadiness {
  promise: Promise<boolean>
  resolve: (authenticated: boolean) => void
  settled: boolean
}

export type ClaudeQuestionRequest =
  | {
      sessionId: string
      questions: AgentQuestion[]
      transport: 'control'
      input: Record<string, unknown>
      controlRequestId: string
    }
  | {
      sessionId: string
      questions: AgentQuestion[]
      transport: 'tool_result'
      callId: string
    }

export interface ClaudePermissionRequest {
  sessionId: string
  input: Record<string, unknown>
}

export function sameClaudeQuestions(left: AgentQuestion[], right: AgentQuestion[]): boolean {
  return (
    left.length === right.length &&
    left.every((question, index) => question.prompt === right[index]?.prompt)
  )
}
