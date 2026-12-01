import type { AgentMessage } from '../types/agent-message'

/**
 * Stable identity of the worker card an Assignment draft run wears on its parent
 * thread.
 *
 * One card per coordinator: a later run replaces the same part instead of
 * stacking a second worker beside it, and the id is what the session panel keys
 * its tab on.
 */
export function assignmentDraftPartId(projectId: string, threadId: string): string {
  return `assignment-draft:${projectId}:${threadId}`
}

/**
 * The failure a thread's own Assignment draft left behind, read from the card
 * that draft published as a working-trace message.
 *
 * A failed turn marks the thread row `failed` with its `lastError`, and a failed
 * draft does exactly the same, so the row alone cannot tell them apart: a normal
 * chat that could not reach its model would wear the draft's card and offer a
 * draft retry for a session it never had. The card is the durable record that a
 * draft actually ran, and only an errored card is the draft's failure.
 */
export function failedAssignmentDraftError(input: {
  messages: readonly AgentMessage[]
  projectId: string
  threadId: string
  lastError: string | undefined
}): string {
  if (!input.lastError) return ''
  const id = assignmentDraftPartId(input.projectId, input.threadId)
  for (const message of input.messages) {
    for (const part of message.parts) {
      if (part.type !== 'subagent' || part.id !== id) continue
      if (part.activity.assignmentDraft !== true) return ''
      if (part.activity.status !== 'error') return ''
      return part.activity.error ?? input.lastError
    }
  }
  return ''
}
