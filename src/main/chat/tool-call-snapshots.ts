import type { AgentPart } from '../../lib/types/agent-message'
import { keepToolCallDetail } from '../../lib/agent-part-merge'

type ToolPart = Extract<AgentPart, { type: 'tool' }>

/**
 * The last snapshot of every tool call of a session, so the snapshot that
 * settles a call can be read as the call it settles.
 *
 * OpenCode's progress and success events repeat a call's id and status and carry
 * no arguments at all. Read on their own they say nothing, and the row they
 * produced lost the command, the path and the sentence the running snapshot had
 * already shown, because the label is derived from those arguments: with none to
 * read, the row fell to the bare name of the primitive (`Shell`) and the
 * argument-less snapshot then carried that name into the stream log.
 *
 * The engine stamps and logs one part per call, so the carry has to happen
 * here rather than in each reader: `keepToolCallDetail` decides what such a
 * snapshot keeps, and the completed part the log records is the whole call. The
 * renderer, a rehydrated trace and every later reader then see the same row.
 *
 * A session's map is dropped when it goes idle, so a long thread costs nothing
 * once its turn is over.
 */
export class ToolCallSnapshots {
  private readonly latest = new Map<string, Map<string, ToolPart>>()

  /** The call's new snapshot with everything its previous snapshots said. */
  carry(sessionId: string, part: ToolPart): ToolPart {
    const calls = this.latest.get(sessionId) ?? new Map<string, ToolPart>()
    this.latest.set(sessionId, calls)
    const existing = calls.get(part.callID)
    const carried = existing ? keepToolCallDetail(existing, part) : part
    calls.set(part.callID, carried)
    return carried
  }

  /** Forget a session whose turn ended. */
  clear(sessionId: string): void {
    this.latest.delete(sessionId)
  }
}
