/**
 * Closing statements this renderer has already drawn in a transcript.
 *
 * A run can write its answer and then keep working (one more call, an
 * automatic retry, a steered follow-up), and a view can be remounted in the
 * middle of that. Handing the text back to the working trace when the run goes
 * busy again pulled a finished answer out of the transcript and left the reader
 * on an empty band while the trace kept growing, so a statement that has been
 * drawn once stays drawn.
 *
 * Module scope on purpose: the memory has to outlive the view that drew it, or
 * leaving the thread and coming back during the same run would surface the
 * text again on the way in and then re-decide it on the way out. Keyed by
 * conversation because the same part id can appear in a fork of the thread.
 */

/** Conversations remembered at once. */
const MAX_CONVERSATIONS = 64
/** Statements remembered per conversation. */
const MAX_PARTS_PER_CONVERSATION = 200

const surfaced = new Map<string, Set<string>>()

/** Whether this conversation already drew that closing statement. */
export function closingTextSurfaced(conversationId: string, partId: string): boolean {
  return surfaced.get(conversationId)?.has(partId) ?? false
}

/** Remember that this conversation drew that closing statement. */
export function rememberSurfacedClosingText(conversationId: string, partId: string): void {
  const existing = surfaced.get(conversationId)
  if (existing) {
    // Re-insert so the map stays in least-recently-used order.
    surfaced.delete(conversationId)
    existing.add(partId)
    surfaced.set(conversationId, existing)
    return
  }
  while (surfaced.size >= MAX_CONVERSATIONS) {
    const oldest = surfaced.keys().next()
    if (oldest.done) break
    surfaced.delete(oldest.value)
  }
  surfaced.set(conversationId, new Set([partId]))
}

/** Trim one conversation's memory to its bound, newest statements kept. */
export function trimSurfacedClosingText(conversationId: string): void {
  const ids = surfaced.get(conversationId)
  if (!ids || ids.size <= MAX_PARTS_PER_CONVERSATION) return
  let excess = ids.size - MAX_PARTS_PER_CONVERSATION
  for (const id of ids) {
    if (excess <= 0) break
    ids.delete(id)
    excess -= 1
  }
}
