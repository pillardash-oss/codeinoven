import { isPawnSubagentPart, type AgentPart } from '$shared/types'
import { isCodeModeToolName } from '$shared/agent-interactions'
import { keepToolCallDetail } from '$shared/agent-part-merge'
import { isCompactionPart, traceSpanOfParts, type TraceSpan } from '$shared/working-trace-span'
import { subagentStatusIsTerminal } from './subagent-presentation'
import { isTodoToolPart } from '$lib/agent-todos'

export type SubagentPart = Extract<AgentPart, { type: 'subagent' }>
export type TraceTextPart = Extract<AgentPart, { type: 'text' }>

/**
 * True when a part is a nested sub-agent step, so a list can be narrowed in one
 * pass. A pawn is a standalone thread, not a nested worker, and is excluded from
 * the working trace and sub-agent panel entirely.
 */
export function isSubagentPart(part: AgentPart): part is SubagentPart {
  return part.type === 'subagent' && !isPawnSubagentPart(part)
}

/**
 * The turn's delegation, from the durable fold plus whatever is mounted.
 *
 * The trace header may not learn about sub-agents from the mounted rows alone: a
 * trace mounts one bounded page at a time and sub-agents are spawned near the
 * start of a long turn, so the page on screen often holds none of them. The fold
 * therefore carries every sub-agent step of the turn beside the window, and this
 * merges it with the rows in view, keeping the fold's order.
 *
 * A mounted snapshot wins over the fold's copy, because the live stream is what
 * advances a worker (running, then completed) between two window reads. The one
 * exception is a finished worker: a stale `running` copy can never take back a
 * status the other side already reported as terminal.
 */
export function mergeTurnSubagents(
  turnWide: readonly SubagentPart[],
  mounted: readonly SubagentPart[]
): SubagentPart[] {
  const byId = new Map<string, SubagentPart>()
  const order: string[] = []
  for (const part of turnWide) {
    if (!byId.has(part.id)) order.push(part.id)
    byId.set(part.id, part)
  }
  for (const part of mounted) {
    const existing = byId.get(part.id)
    if (existing === undefined) {
      order.push(part.id)
      byId.set(part.id, part)
      continue
    }
    byId.set(part.id, subagentIsSettled(existing) ? existing : part)
  }
  const merged: SubagentPart[] = []
  for (const id of order) {
    const part = byId.get(id)
    if (part) merged.push(part)
  }
  return merged
}

/** True once a sub-agent step reported a terminal lifecycle state. */
function subagentIsSettled(part: SubagentPart): boolean {
  return subagentStatusIsTerminal(part.activity.status) || part.activity.time?.end !== undefined
}

/**
 * Keep one renderable lifecycle state per part ID while preserving the order in
 * which each part first appeared. Harnesses may repeat a tool call as its state
 * advances, and keyed Svelte lists require those lifecycle IDs to be unique.
 *
 * Parts that render as nothing — empty text placeholders emitted at each step
 * start, the step markers themselves, and pawn activity records (which live on
 * the side rail and coordinator board, not the trace) — are dropped first so
 * the header count always matches the number of visible trace entries.
 *
 * A `step-finish` part is bookkeeping, not work: it carries the step's token and
 * cost accounting, which usage readers consume, but it draws no row of its own.
 * Rendering it printed the harness's own `reason` as a line of the trace
 * (`Step complete · tool-calls`), which told the reader nothing the steps above
 * it had not already shown.
 */
export function latestWorkingTraceParts(parts: AgentPart[]): AgentPart[] {
  const renderable = parts.filter((part) => {
    if (isPawnSubagentPart(part)) return false
    if (part.type === 'text') return part.text.trim().length > 0
    if (part.type === 'step-start' || part.type === 'step-finish') return false
    return true
  })
  const latestParts: AgentPart[] = []
  const indexesById = new Map<string, number>()

  for (const part of renderable) {
    const existingIndex = indexesById.get(part.id)
    if (existingIndex === undefined) {
      indexesById.set(part.id, latestParts.length)
      latestParts.push(part)
      continue
    }
    latestParts[existingIndex] = part
  }

  return latestParts
}

/**
 * One chain of thought in a turn's trace: the thinking and tool work an agent
 * runs, closed by the text it writes when it stops to report.
 */
export interface TraceChain {
  /**
   * Stable key for the chain, and the identity the reader's fold is kept
   * against.
   *
   * A chain with steps is keyed by the step that opened it, which is the only
   * part that exists both before and after it produces its output: the work is
   * appended to a chain, and the text that closes it arrives last. Keying an
   * output chain by that text instead remounted every live chain the moment the
   * agent spoke, which destroyed the reader's own state inside it   an open
   * reasoning block, an expanded tool card, a chain they folded   at exactly
   * the moment they were reading it. Appending work to a live turn must never
   * take away what the reader opened.
   *
   * A chain with no steps (two text records in a row) is keyed by its text.
   *
   * The one identity change left is the chain the mounted window starts inside:
   * paging an older page prepends steps to it, so it is now opened by an older
   * step and remounts once, replaying its own fold. That is a page the reader
   * asked for and it costs that one chain, where the output-keyed identity cost
   * every live chain on every message.
   */
  id: string
  /** Reasoning, tool, sub-agent, compaction and file entries behind the output. */
  steps: AgentPart[]
  /** The text this chain produced, or null while its work is still in flight. */
  output: TraceTextPart | null
}

/**
 * Group a turn's trace entries into chains of thought.
 *
 * A chain of thought is the work an agent does before it says something: the
 * reasoning and tool calls it runs, closed by the text it writes when it stops
 * to report. Grouping on the text is what keeps a long trace readable, because
 * each block the agent wrote is the outcome of the steps above it, so the trace
 * reads as a sequence of answered questions instead of one flat log.
 *
 * The turn's closing statement is not in this list (the transcript renders it),
 * so the steps that led to the answer form a trailing chain with no output.
 * Models that never reason still group correctly: their tool runs sit between
 * whatever running commentary the harness recorded as text.
 */
export function groupTraceIntoChains(parts: readonly AgentPart[]): TraceChain[] {
  const chains: TraceChain[] = []
  let steps: AgentPart[] = []
  for (const part of parts) {
    if (part.type === 'text') {
      // A record re-emitted with a shifted block layout used to land the same
      // paragraph twice, as an output-only chain beside the chain that already
      // reported it. Only that shape is dropped: an identical paragraph that
      // follows real work is a deliberate repeat.
      const previous = chains[chains.length - 1]
      if (previous !== undefined && previous.output?.text === part.text) {
        if (steps.length === 0) continue
        if (previous.steps.length === 0) chains.pop()
      }
      chains.push({ id: steps[0]?.id ?? part.id, steps, output: part })
      steps = []
      continue
    }
    steps.push(part)
  }
  if (steps.length > 0) chains.push({ id: steps[0].id, steps, output: null })
  return chains
}

/**
 * Wall-clock window one step occupied, when the harness reported timestamps.
 * The span itself lives in shared code: the main process measures the whole
 * folded turn with the same helper, so the trace header and the rows under it
 * can never disagree.
 */
export type TraceChainSpan = TraceSpan

/** The wall-clock span a chain's steps occupied, or null when none reported one. */
export function traceChainSpan(chain: TraceChain): TraceChainSpan | null {
  return traceSpanOfParts(chain.steps)
}

/**
 * What a chain of thought holds, for the per-chain markers on its header: a
 * compaction, how many sub-agents it delegated to, and whether it ran code-mode
 * work. It lets a reader see where an action happened without opening the
 * steps, while the trace header keeps the turn-wide totals.
 */
export interface TraceChainMarkers {
  compacted: boolean
  subagentCount: number
  codeMode: boolean
}

export function traceChainMarkers(chain: TraceChain): TraceChainMarkers {
  let compacted = false
  let subagentCount = 0
  let codeMode = false
  for (const step of chain.steps) {
    if (isCompactionPart(step)) compacted = true
    else if (isSubagentPart(step)) subagentCount += 1
    else if (step.type === 'tool' && (step.codeMode === true || isCodeModeToolName(step.tool))) {
      codeMode = true
    }
  }
  return { compacted, subagentCount, codeMode }
}

/**
 * Whether a chain's reported text is drawn as prose in the trace body.
 *
 * Always when the chain produced text, whether its turn is still working or has
 * settled. The words an agent writes between tool calls are its message to the
 * reader about the work in flight: withholding them while the live trace was
 * open left a reader who had to answer a question or judge a proposal with no
 * explanation at all. The trace header still says whether the turn is working,
 * and the transcript still owns the turn's closing answer.
 *
 * A settled chain keeps its text for the same reason: the prose is what the
 * steps produced, and the reader's own fold decides whether the steps above it
 * are open.
 */
export function traceChainShowsOutput(input: { chain: TraceChain }): boolean {
  return input.chain.output !== null
}

/**
 * The wall-clock span an entire trace occupied: the earliest start to the
 * latest end across every entry it holds. This is what the trace header shows
 * as the turn's total duration, so it reads the same whether the work arrived
 * as one chain or several.
 */
export function tracePartsSpan(parts: readonly AgentPart[]): TraceChainSpan | null {
  return traceSpanOfParts(parts)
}

/**
 * A live turn must mount the trace shell even before its first part streams
 * in — otherwise a busy thread renders as a bare "Working..." line with no
 * card, instead of the spinner/header that tells the user something is
 * actually happening.
 */
export function shouldMountWorkingTrace(turnPartsLength: number, traceIsLive: boolean): boolean {
  return turnPartsLength > 0 || traceIsLive
}

/**
 * Whether a live turn's trace may render the durable fold.
 *
 * The fold is a thread-wide log scoped to the newest turn-opening prompt, and a
 * trace header states that fold's own totals: its step count, its span, whether
 * it compacted. A body assembled without it therefore cannot match its own
 * header, and that is the shape of the defect this rule exists to prevent: a run
 * reporting ninety-two steps over the three rows a stale message mirror still
 * carried.
 *
 * Two things can make the fold the wrong list to draw:
 *
 * - It belongs to an earlier turn than the one being assembled. Its entries
 *   would render under a prompt that postdates them.
 * - A prompt was delivered whose turn has not opened in the mirror yet, and the
 *   fold's boundary is still behind that prompt   the same disagreement, one
 *   poll apart. Once the boundary reaches the prompt, the fold is that prompt's
 *   own work and is exactly what the header is counting.
 */
export function foldFeedsLiveTurn(input: {
  /** True while a delivered prompt has no assistant row in the mirror yet. */
  pendingLiveTurn: boolean
  /** True when the fold's boundary sits at or after this turn's own prompt. */
  foldBelongsToTurn: boolean
  /** The boundary the fold was read against, when a read stated one. */
  foldBoundaryTs: number | null
  /** Creation time of the prompt that opened the turn being assembled. */
  promptCreatedAt: number | undefined
}): boolean {
  if (!input.foldBelongsToTurn) return false
  if (!input.pendingLiveTurn) return true
  if (input.foldBoundaryTs === null) return false
  if (input.promptCreatedAt === undefined) return true
  return input.foldBoundaryTs >= input.promptCreatedAt
}

/**
 * How the live poll's change read may reach the mounted fold.
 *
 * A poll asks the log what it touched since its cursor, so the answer is a delta
 * and never a window: it holds the entries that moved, not the turn. Merged onto
 * a fold that already holds its page, that is exactly right. Merged onto a fold
 * that holds nothing   a boundary the fold was reset for, a cache the thread was
 * away long enough to lose   it mounts whatever three entries happened to move
 * since the previous poll as if they were the whole trace, under a header whose
 * totals come from the full read: three rows stating ninety-two steps. The page
 * read is what says how big the turn is, so an empty fold takes that instead.
 */
export function changeReadMount(option: {
  foldPartCount: number
  windowLoaded?: boolean
}): 'merge' | 'reload' {
  if (option.windowLoaded === false) return 'reload'
  return option.foldPartCount === 0 ? 'reload' : 'merge'
}

/**
 * How many trace parts the mounted fold holds, ignoring the task-list parts
 * that ride beside a page and never render in the trace.
 */
export function mountedTracePartCount(parts: readonly AgentPart[]): number {
  let count = 0
  for (const part of parts) {
    if (!isTodoToolPart(part) && !isPawnSubagentPart(part)) count += 1
  }
  return count
}

/**
 * How many thinking and tool steps the mounted trace holds.
 *
 * Text parts are prose, not steps, and task-list entries ride out of band, so
 * this is the count to compare against a turn's `totalSteps` when deciding
 * whether older steps are still missing from the mounted window.
 */
export function mountedTraceStepCount(parts: readonly AgentPart[]): number {
  let count = 0
  for (const part of parts) {
    if (part.type !== 'text' && !isTodoToolPart(part) && !isPawnSubagentPart(part)) count += 1
  }
  return count
}

/** Whether a trace state may still have older steps to page in.
 *
 * `hasOlder` is the durable fold's direct flag, but a live trace can learn its
 * total through a change read before any window flag is set. Comparing the
 * mounted steps against the turn's total recovers that case instead of
 * refusing every older-page request while the header states more steps than
 * are on screen. */
export function traceMayHaveOlderSteps(state: {
  hasOlder: boolean
  totalSteps: number
  parts: readonly AgentPart[]
}): boolean {
  return state.hasOlder || state.totalSteps > mountedTraceStepCount(state.parts)
}

/**
 * Whether the durable fold holds trace entries older than the mounted ones.
 *
 * A change read ships the fold's total but not a window, so it cannot say
 * `hasOlder` directly. The client can still prove there are older entries from
 * the total alone: every folded part has a unique id and the mounted fold is
 * deduped by id, so a total larger than the mounted trace count means entries
 * are missing. Without this a fold that grew from live events (or a trimmed
 * cache) kept `hasOlder` false forever, which disabled the trace's lazy paging
 * while its header reported the whole turn's step count.
 */
export function changeReadHasOlder(input: { total: number; parts: readonly AgentPart[] }): boolean {
  return input.total > mountedTracePartCount(input.parts)
}

/**
 * Whether a change read's fold total proves the mounted trace holds entries the
 * log no longer does, which means the fold belongs to a rewritten log and the
 * newest page must be remounted.
 *
 * Compared against the trace parts only: a task-list entry appended from the
 * live event stream sits beside the trace and rides out of band in every durable
 * read, so counting it made a complete fold look oversized and remounted the
 * newest page on every poll, collapsing a long working trace back to its first
 * rows before the reader could scroll into the older work.
 */
export function changeReadShrank(input: { total: number; parts: readonly AgentPart[] }): boolean {
  return input.total < mountedTracePartCount(input.parts)
}

/**
 * Fold one sub-agent lifecycle snapshot onto the previous one. A worker streams
 * partial activity (it starts before its model is known, its description is
 * refined, its output arrives at the end), so every later snapshot only fills
 * gaps and never erases what already landed.
 */
export function mergeSubagentParts(current: SubagentPart, update: SubagentPart): SubagentPart {
  const currentTime = current.activity.time
  const updateTime = update.activity.time
  const start = currentTime?.start ?? updateTime?.start
  return {
    ...current,
    activity: {
      ...current.activity,
      status: update.activity.status,
      agent: update.activity.agent || current.activity.agent,
      description:
        update.activity.description === 'Delegated task'
          ? current.activity.description
          : update.activity.description,
      prompt: update.activity.prompt ?? current.activity.prompt,
      childSessionId: update.activity.childSessionId ?? current.activity.childSessionId,
      providerTaskId: update.activity.providerTaskId ?? current.activity.providerTaskId,
      providerId: update.activity.providerId ?? current.activity.providerId,
      modelId: update.activity.modelId ?? current.activity.modelId,
      background: current.activity.background || update.activity.background,
      output: update.activity.output ?? current.activity.output,
      error: update.activity.error ?? current.activity.error,
      time: start !== undefined ? { start, end: updateTime?.end ?? currentTime?.end } : undefined
    }
  }
}

/**
 * A part has finished its lifecycle when its terminal status or an explicit end
 * timestamp is present. Terminal snapshots must always win part merges: letting
 * a stale `running` snapshot survive keeps tool durations ticking forever after
 * the call actually completed.
 */
function isTerminalWorkingPart(part: AgentPart): boolean {
  if (part.type === 'tool') {
    return (
      part.state.status === 'completed' ||
      part.state.status === 'error' ||
      part.state.time?.end !== undefined
    )
  }
  if (part.type === 'subagent') {
    return subagentStatusIsTerminal(part.activity.status) || part.activity.time?.end !== undefined
  }
  return false
}

/** Pick the snapshot of one part that carries the most complete lifecycle. */
function moreCompleteWorkingPart(current: AgentPart, incoming: AgentPart): AgentPart {
  if (
    current.type === incoming.type &&
    isTerminalWorkingPart(current) !== isTerminalWorkingPart(incoming)
  ) {
    // Whichever side carries the terminal lifecycle state wins, regardless of
    // which list was passed as "preferred".
    const settled = isTerminalWorkingPart(incoming) ? incoming : current
    const other = settled === incoming ? current : incoming
    return settled.type === 'tool' && other.type === 'tool'
      ? keepToolCallDetail(other, settled)
      : settled
  }
  if (
    current.type === incoming.type &&
    (current.type === 'text' || current.type === 'reasoning') &&
    (incoming.type === 'text' || incoming.type === 'reasoning')
  ) {
    if (incoming.text.startsWith(current.text) && incoming.text.length > current.text.length) {
      return incoming
    }
    if (current.text.startsWith(incoming.text) && current.text.length > incoming.text.length) {
      return current
    }
  }
  if (current.type === 'subagent' && incoming.type === 'subagent') {
    return mergeSubagentParts(current, incoming)
  }
  return current
}

/**
 * Merge two views of the same turn's parts, deduped by id and ordered by
 * `preferred` first-seen order.
 *
 * Order is the whole point: a working trace window is pinned to an entry and
 * only ever grows at its tail, so the assembled list must be in stream order.
 * The durable stream log is that order (the fold keeps first-seen order), and
 * parts only the mirror holds are appended after it. `preferred` never erases a
 * fallback copy: whichever snapshot carries the terminal lifecycle state or the
 * longer text wins.
 */
export function mergeWorkingParts(
  preferred: readonly AgentPart[],
  fallback: readonly AgentPart[]
): AgentPart[] {
  const byId: Map<string, AgentPart> = new Map()
  const order: string[] = []
  for (const part of preferred) {
    if (!byId.has(part.id)) order.push(part.id)
    byId.set(part.id, part)
  }
  for (const part of fallback) {
    const existing = byId.get(part.id)
    if (existing === undefined) {
      order.push(part.id)
      byId.set(part.id, part)
    } else {
      byId.set(part.id, moreCompleteWorkingPart(existing, part))
    }
  }
  const merged: AgentPart[] = []
  for (const id of order) {
    const part = byId.get(id)
    if (part) merged.push(part)
  }
  return merged
}

/**
 * Combine a turn's leading context, its durable fold window and its mirrored
 * assistant parts into one chronological body.
 *
 * Either side may carry the longer timeline: a live owner mirrors every
 * streamed part while the durable fold holds only its newest page, and a
 * foreign window can hold the newest durable page while its mirror still waits
 * for an assistant row. Order from the longer list and overlay the other, so a
 * newest-window suffix never lands above the older steps that followed it.
 */
export function mergeTurnTraceParts(
  leading: readonly AgentPart[],
  durable: readonly AgentPart[],
  working: readonly AgentPart[]
): AgentPart[] {
  const base = durable.length >= working.length ? durable : working
  const overlay = base === durable ? working : durable
  return [...leading, ...mergeWorkingParts(base, overlay)]
}
