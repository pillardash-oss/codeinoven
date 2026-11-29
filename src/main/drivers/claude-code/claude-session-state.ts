import type { AgentQuestion } from '../../../lib/types'

/** Per-session interaction and background-agent lifetime types. */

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
