import type { AgentPart } from '../../lib/types/agent-message'
import { toolInputActionLabel } from '../../lib/tool-action-label'

type TextPart = Extract<AgentPart, { type: 'text' }>
type ToolPart = Extract<AgentPart, { type: 'tool' }>

interface Lead {
  partId: string
  text: string
  consumed: boolean
}

/**
 * The sentence an agent wrote just before a tool call, handed to that one call.
 *
 * Codex, Cline and ACP agents send a shell call with the command alone, so the
 * lead-in is the only statement of what the call is for. A lead-in introduces
 * exactly one call: the first call after it takes it (or, when that call
 * already labels itself, spends it), so a step's later calls never repeat it.
 */
export class ToolCallNarration {
  private leads = new Map<string, Lead>()
  /** Lead-ins already handed out, per session and call, so every later
   *  snapshot of that call keeps its label. */
  private given = new Map<string, Map<string, string>>()

  /** Remember the latest text block of a session. */
  noteText(sessionId: string, part: TextPart): void {
    const current = this.leads.get(sessionId)
    if (current?.partId === part.id) {
      current.text = part.text
      return
    }
    this.leads.set(sessionId, { partId: part.id, text: part.text, consumed: false })
  }

  /** The lead-in this call should be labelled with, if any. */
  take(sessionId: string, part: ToolPart): string | undefined {
    const given = this.given.get(sessionId)?.get(part.callID)
    if (given) return given
    const lead = this.leads.get(sessionId)
    if (!lead || lead.consumed) return undefined
    const input = part.state.input ?? {}
    // A call that names itself owns the lead-in without needing it.
    if (part.actionLabel || toolInputActionLabel(input)) {
      lead.consumed = true
      return undefined
    }
    // Arguments still streaming: the call may yet name itself.
    if (Object.keys(input).length === 0 && part.state.status === 'pending') return undefined
    lead.consumed = true
    const calls = this.given.get(sessionId) ?? new Map<string, string>()
    calls.set(part.callID, lead.text)
    this.given.set(sessionId, calls)
    return lead.text
  }

  /** Forget a session whose turn ended. */
  clear(sessionId: string): void {
    this.leads.delete(sessionId)
    this.given.delete(sessionId)
  }
}
