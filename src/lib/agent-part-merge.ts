import type { AgentPart, AgentToolStatus } from './types'

/** Sub-agent lifecycle states that mean the worker is over, whatever its
 *  outcome. A snapshot carrying one may never be replaced by a live one. */
const SETTLED_SUBAGENT_STATUSES: ReadonlySet<AgentToolStatus> = new Set([
  'completed',
  'error',
  'aborted'
])

type ToolPart = Extract<AgentPart, { type: 'tool' }>

/**
 * A later snapshot of a tool call, keeping what the earlier one already said.
 *
 * Some harnesses drop the arguments, the tool name and the action label from
 * the snapshots that settle a call (OpenCode's progress and success events
 * carry none of them). Taking such a snapshot whole left a finished row with no
 * command, path or label, so the call kept only its status. A snapshot that
 * omits one of these keeps the one already shown.
 *
 * The label goes with the arguments, never instead of them. A label is the
 * arguments spelled in words, so a snapshot that dropped every argument still
 * arrives wearing the bare name its empty input produces (`Shell`), and letting
 * that non-empty string win erased the sentence the running snapshot had already
 * shown   the call read `Shell` with no command beside it. A snapshot with no
 * arguments therefore keeps the label it found, unless the harness itself
 * states a title for the call, which is a label that needs no arguments.
 */
export function keepToolCallDetail(existing: ToolPart, incoming: ToolPart): ToolPart {
  const droppedArguments =
    Object.keys(incoming.state.input ?? {}).length === 0 &&
    Object.keys(existing.state.input ?? {}).length > 0
  const keepInput = droppedArguments
  const keepTool = !incoming.tool && Boolean(existing.tool)
  const statesItsOwnTitle = Boolean(incoming.state.title?.trim())
  const keepLabel =
    Boolean(existing.actionLabel) &&
    (!incoming.actionLabel || (droppedArguments && !statesItsOwnTitle))
  if (!keepInput && !keepTool && !keepLabel) return incoming
  return {
    ...incoming,
    ...(keepTool ? { tool: existing.tool } : {}),
    ...(keepLabel ? { actionLabel: existing.actionLabel } : {}),
    ...(keepInput ? { state: { ...incoming.state, input: existing.state.input } } : {})
  }
}

/**
 * Merge an incoming streamed part snapshot with the part already accumulated in
 * the consumer's cache (renderer store, or the durable working-trace fold).
 * Shared by the renderer and the main process so both assemble a streamed
 * transcript identically.
 *
 * Drivers emit `message.part.updated` snapshots alongside `message.part.delta`
 * streams. A snapshot must always be a superset of what the deltas streamed,
 * but several harness paths violate that: reasoning items that complete with
 * empty text (Codex puts reasoning in `summary`), final thinking blocks that
 * arrive summary-only or truncated, and mid-stream echoes of shorter text.
 * Accepting such a snapshot wipes text the user already watched stream and
 * never recovers it (the cut-off-thinking symptom), so a snapshot whose text is
 * a prefix of the accumulated text keeps the accumulated text and takes the
 * snapshot's newer metadata instead. Genuine replacements, longer text, and a
 * stream that a reordered append shuffled (see `streamFitsSnapshot`) win
 * outright.
 */
export function mergeStreamedPart(existing: AgentPart, incoming: AgentPart): AgentPart {
  if (incoming.id !== existing.id) return incoming
  if (incoming.type !== existing.type) return incoming
  // A tool's action label is stamped when the call is first seen, and some
  // harnesses drop the arguments that named the action from the snapshot that
  // settles the call. The row must not lose the words the user just read, so a
  // snapshot carrying no label keeps the one already shown.
  if (incoming.type === 'tool' && existing.type === 'tool') {
    return keepToolCallDetail(existing, incoming)
  }
  if (incoming.type === 'subagent' && existing.type === 'subagent') {
    return mergeSubagentSnapshot(existing, incoming)
  }
  if (incoming.type !== 'text' && incoming.type !== 'reasoning') return incoming
  const streamedText: string =
    existing.type === 'text' || existing.type === 'reasoning' ? existing.text : ''
  const arrivingText: string =
    incoming.type === 'text' || incoming.type === 'reasoning' ? incoming.text : ''
  const merged = { ...incoming, ...streamedSummaryPatch(existing, incoming) }
  if (
    incoming.type === 'reasoning' &&
    arrivingText !== streamedText &&
    streamFitsSnapshot(streamedText, arrivingText)
  ) {
    // Everything streamed is present in the snapshot, only in a different order
    // (a reordered append scrambled the stream, see StorageEngine.appendRaw), so
    // the snapshot is strictly more complete. Adopting its order cannot lose
    // streamed text, and it is the only way a scrambled trace gets cleaned up
    // when the final reasoning block arrives.
    return merged
  }
  if (
    (arrivingText.length < streamedText.length && streamedText.startsWith(arrivingText)) ||
    (incoming.type === 'reasoning' && !arrivingText.startsWith(streamedText))
  ) {
    // Stale, shortened, or summary-only reasoning snapshot: keep the
    // accumulated text and take the snapshot's newer metadata. Reasoning is an
    // append-only stream; a divergent snapshot is never allowed to erase it.
    return { ...merged, text: streamedText }
  }
  return merged
}

/**
 * Merge two snapshots of one delegated worker.
 *
 * A settled worker (completed, failed, stopped) has no way back to life, but the
 * stream can deliver one last stale `running` snapshot after the terminal one:
 * pi flushes a background spawn's remaining tool-execution update after the
 * call's result already reported the failure, and that update carries no
 * structured payload, so it can only restate `running`. Adopting it put the card
 * back to "Working" for good where every other surface   the sub-agent session,
 * the parent's own report   said the worker had failed, and the trace header
 * then counted it as an active sub-agent on a turn that was long over.
 *
 * The terminal snapshot therefore keeps the lifecycle fields it settled   status,
 * time range, error and output   while any other newer metadata the stale
 * snapshot carries still lands. This also heals logs written before the driver
 * stopped emitting the regression, because the durable fold merges through here.
 */
function mergeSubagentSnapshot(
  existing: Extract<AgentPart, { type: 'subagent' }>,
  incoming: Extract<AgentPart, { type: 'subagent' }>
): AgentPart {
  if (
    !SETTLED_SUBAGENT_STATUSES.has(existing.activity.status) ||
    SETTLED_SUBAGENT_STATUSES.has(incoming.activity.status)
  ) {
    return incoming
  }
  return {
    ...incoming,
    activity: {
      ...incoming.activity,
      status: existing.activity.status,
      time: existing.activity.time,
      ...(existing.activity.error === undefined ? {} : { error: existing.activity.error }),
      ...(existing.activity.output === undefined ? {} : { output: existing.activity.output })
    }
  }
}

/**
 * The summary to carry across a reasoning snapshot.
 *
 * Reasoning summaries arrive on their own channel (Codex
 * `item/reasoning/summaryTextDelta`) and, like reasoning text, are append-only.
 * A completion snapshot routinely omits the summary the deltas already
 * delivered, or echoes a truncated prefix of it, so adopting the snapshot
 * verbatim would erase the summary the user watched stream. The accumulated
 * summary wins unless the snapshot carries a genuinely more complete value.
 *
 * Returns an empty patch whenever the snapshot's own summary should stand, so
 * spreading it over the incoming part is a no-op.
 */
function streamedSummaryPatch(existing: AgentPart, incoming: AgentPart): { summary?: string } {
  if (existing.type !== 'reasoning' || incoming.type !== 'reasoning') return {}
  const streamed = existing.summary ?? ''
  // Nothing streamed to protect, or the snapshot already restates it.
  if (streamed === '') return {}
  const arriving = incoming.summary ?? ''
  if (streamed === arriving) return {}
  if (streamFitsSnapshot(streamed, arriving)) return {}
  if (arriving.length < streamed.length && streamed.startsWith(arriving)) {
    return { summary: streamed }
  }
  if (!arriving.startsWith(streamed)) return { summary: streamed }
  return {}
}

/**
 * Append one streamed delta to the field it targets on an accumulated part.
 * Shared by the main-process fold, the durable turn-stream fold, and the
 * renderer so all three assemble streamed parts identically.
 *
 * Codex streams a reasoning item on two channels: `item/reasoning/textDelta`
 * carries the reasoning text and `item/reasoning/summaryTextDelta` carries the
 * concise summary. Collapsing both into `text` made the same sentences render
 * twice in the thinking block (once as the body, once under "Thinking
 * summary"), so each channel now writes its own field.
 */
export function appendPartDelta(part: AgentPart, field: string, delta: string): AgentPart {
  if (delta === '') return part
  if (field === 'text' && (part.type === 'text' || part.type === 'reasoning')) {
    return { ...part, text: `${part.text}${delta}` }
  }
  if (field === 'summary' && part.type === 'reasoning') {
    return { ...part, summary: `${part.summary ?? ''}${delta}` }
  }
  return part
}

/**
 * True when a reasoning part's summary repeats the body it accompanies, so
 * rendering both would show the same sentences twice. Harness streams that
 * collapse their reasoning-text and reasoning-summary channels into one field
 * produce this shape, and sessions persisted before that collapse was fixed
 * still carry it.
 *
 * Comparison ignores whitespace and Markdown emphasis markers: Codex wraps
 * every summary line in `**` and joins the lines with `\n`, while the same
 * sentences arrive concatenated in the body, so a literal string compare would
 * miss the duplicate. Only full equality counts   a genuinely shorter summary
 * whose words also appear somewhere in a long body is still a real summary and
 * must keep rendering.
 */
export function reasoningSummaryRepeatsBody(text: string, summary: string): boolean {
  const body = normalizeReasoningComparison(text)
  const condensed = normalizeReasoningComparison(summary)
  if (body === '' || condensed === '') return false
  return body === condensed
}

/** Longest title kept from a reasoning block, in characters. The row that shows
 *  it truncates to the available width in CSS, so this only bounds the string
 *  a pathological single-line summary can hand to the renderer. */
const REASONING_TITLE_MAX_CHARS = 160

/**
 * The one-line title of a reasoning block, so a reader can tell one folded
 * "Thinking" row from the next without opening each in turn.
 *
 * Providers that ship reasoning summaries write a bold heading as their first
 * line (Codex: `**Evaluating build output**`); providers that ship only a
 * reasoning body get their first line instead. Markdown heading and emphasis
 * markers are stripped so the title reads as plain words, and the result is
 * empty when the block carries nothing to show.
 */
export function reasoningBlockTitle(text: string, summary: string): string {
  const source = summary.trim() === '' ? text : summary
  const line = source
    .split('\n')
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate !== '')
  if (line === undefined) return ''
  const title = line
    .replace(/^#{1,6}\s*/u, '')
    .replace(/^(\*\*|__)(.+?)(\*\*|__)(?=\s|$)/u, '$2')
    .replace(/^(\*|_)(.+?)(\*|_)(?=\s|$)/u, '$2')
    .trim()
  return title.length > REASONING_TITLE_MAX_CHARS
    ? `${title.slice(0, REASONING_TITLE_MAX_CHARS)}…`
    : title
}

/** Strip the whitespace and Markdown emphasis markers that differ between a
 *  reasoning body and its summary without changing the words compared. Only
 *  `*` and whitespace are removed: they are exactly what separates the two
 *  copies of the Codex shape, while leaving identifiers (`snake_case`) and
 *  inline code untouched so a real summary is never mistaken for a duplicate. */
function normalizeReasoningComparison(value: string): string {
  return value.replace(/[*\s]+/gu, '')
}

/**
 * True when every code point the streamed text holds also appears in the
 * snapshot, so adopting the snapshot cannot drop streamed content: the stream
 * is a reordering of the snapshot (or a reordered prefix of it), never a
 * divergent rewrite. Compares code points, never UTF-16 units, so surrogate
 * pairs survive intact. A snapshot shorter than the stream can never qualify,
 * which keeps the stale/truncated-snapshot protection intact.
 */
function streamFitsSnapshot(streamed: string, snapshot: string): boolean {
  if (streamed.length > snapshot.length) return false
  const available = new Map<string, number>()
  for (const character of snapshot) available.set(character, (available.get(character) ?? 0) + 1)
  for (const character of streamed) {
    const count = available.get(character)
    if (count === undefined) return false
    if (count === 1) available.delete(character)
    else available.set(character, count - 1)
  }
  return true
}
