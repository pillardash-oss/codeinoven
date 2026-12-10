import type { HeldSteerPayload } from '../../../lib/types'

/**
 * `HeldSteerPayload` lives in the shared types because a recall hands it back
 * over IPC: the engine stores exactly this shape and returns it unchanged when
 * the user takes a held steer back into the composer queue.
 */
export type { HeldSteerPayload } from '../../../lib/types'

/** The separator between two steered messages folded into one. */
const HELD_STEER_JOIN = '\n'

/**
 * Fold one steered message's words into another.
 *
 * The hold used to keep a single steer per session and silently overwrite it,
 * so only the last message ever reached the harness while the earlier one
 * stayed on screen with its recall control: a message the agent never got.
 * When two steers are undoable at the same moment they are one request, so the
 * earlier words lead and the new ones follow on the next line.
 */
export function mergeHeldSteerText(previous: string, next: string): string {
  if (previous.trim().length === 0) return next
  if (next.trim().length === 0) return previous
  return `${previous}${HELD_STEER_JOIN}${next}`
}

/** Keep the first entry for every key, so a folded steer carries each file,
 *  selection or task reference exactly once. */
function dedupeBy<T>(entries: readonly T[], key: (entry: T) => string): T[] {
  const seen = new Set<string>()
  const kept: T[] = []
  for (const entry of entries) {
    const id = key(entry)
    if (seen.has(id)) continue
    seen.add(id)
    kept.push(entry)
  }
  return kept
}

/** Fold an earlier held steer's whole payload into the message steering now. */
export function mergeHeldSteerPayload(
  previous: HeldSteerPayload,
  next: HeldSteerPayload
): HeldSteerPayload {
  return {
    text: mergeHeldSteerText(previous.text, next.text),
    promptText: mergeHeldSteerText(
      previous.promptText ?? previous.text,
      next.promptText ?? next.text
    ),
    attachments: dedupeBy([...previous.attachments, ...next.attachments], (attachment) =>
      attachment.filename ? `${attachment.url}\n${attachment.filename}` : attachment.url
    ),
    promptReferences: dedupeBy(
      [...previous.promptReferences, ...next.promptReferences],
      (reference) => reference.id
    ),
    projectReferences: dedupeBy(
      [...previous.projectReferences, ...next.projectReferences],
      (reference) => `${reference.kind}:${reference.path}`
    ),
    taskReferences: dedupeBy(
      [...previous.taskReferences, ...next.taskReferences],
      (reference) => `${reference.assignmentId}:${reference.taskId}`
    )
  }
}
