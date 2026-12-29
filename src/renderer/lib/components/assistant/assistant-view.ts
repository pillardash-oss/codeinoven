import { formatCompactAge, formatDateTime } from '$shared/date-time-format'
import {
  describeRelativeTime,
  isAssistantSetupThread,
  assistantAgentsComplete,
  assistantKnowledgeComplete,
  assistantIsScheduled,
  parseDayOfMonth,
  type AgentCapabilityCatalog,
  type BackgroundRun,
  type BackgroundRunOutcome,
  type BackgroundRunReason,
  type MissedRun,
  type MissedRunReason,
  isGroupDispatchedRun,
  type Assistant,
  type AssistantConnection,
  type AssistantSchedule,
  type ScheduleCadence,
  type Thread,
  type UtilityCatalog,
  type UtilityDefinition
} from '$shared/types'
import { normalizePlanDelivery, normalizePlanPriority } from '$shared/assistant-reporting'
import {
  ASSISTANT_PERSONALITY_HEADING,
  ASSISTANT_PERSONALITY_SECTION_TITLE,
  assistantPersonalityDocument
} from '$shared/assistant-personality'
import type { ComposerAssistantTag } from '../chats/composer-mentions'
import { assistantAccentColor } from '../../assistant-icons'
import { assistantTagIconHtml } from './assistant-tag-badge'
import {
  parseAssistantPlanJson,
  type AssistantPlan,
  type AssistantPlanConnection
} from '$shared/assistant-plan'
import {
  settledThreadReadsUnread,
  threadStatusPolicy,
  type ThreadStatusTone
} from '$shared/thread-status-policy'
import {
  buildConnectionLibrary,
  connectionNamesOverlap,
  findConnectionEntry,
  normalizeConnectionName,
  type ConnectionLibraryEntry
} from './connection-library'

/**
 * Pure presentation logic for Assistant View, kept out of the components so the
 * row/tab rules can be unit-tested without a DOM.
 */

/** The Missed runs tab only exists when at least one run was missed. */
export function missedTabVisible(runs: readonly MissedRun[]): boolean {
  return runs.length > 0
}

/**
 * Why a missed fire was not run, as one sentence for the surfaces. A record
 * written before the reason existed is treated as `app-closed`, which is what
 * every miss meant then.
 */
export function missedRunReasonText(reason: MissedRunReason | undefined): string {
  return reason === 'delayed'
    ? 'The app was open but could not start this run in time.'
    : 'The app was not running when this run was due.'
}

/** Group key for missed runs whose task belongs to no assistant. */
export const UNGROUPED_MISSED_RUNS = '__ungrouped__'

/** Group key for background runs whose task belongs to no assistant. */
export const UNGROUPED_BACKGROUND_RUNS = '__ungrouped_background_runs__'

/** The neutral label every assistant-less bucket wears. */
const UNGROUPED_ACTIVITY_LABEL = 'Tasks without an assistant'

/** One assistant's activity, whatever mix of notices, missed fires and runs. */
export interface AssistantActivityGroup<T> {
  /** Assistant id, or the ungrouped key for activity owned by no assistant. */
  key: string
  /** Assistant name, or the neutral label used for assistant-less activity. */
  label: string
  /** The assistant's entries, newest first. */
  items: T[]
  /** Newest activity time in the group; drives the top-of-list ordering. */
  latestAt: number
}

/**
 * Group per-assistant activity, newest first at both levels.
 *
 * Each entry names the assistant it belongs to and the moment it reports (`at`).
 * One group is produced per assistant, plus one for everything owned by no
 * assistant. Inside a group the newest entry leads, and the groups themselves are
 * ordered by their newest entry, so an assistant that just updated jumps to the top
 * and its fresh update reads as the first message under it. The sort is stable,
 * so entries reporting the same moment keep the order their source handed them.
 */
export function groupActivityByAssistant<T extends { assistantId?: string | null; at: number }>(
  items: readonly T[],
  assistantNameById: ReadonlyMap<string, string>,
  ungrouped: { key: string; label?: string }
): AssistantActivityGroup<T>[] {
  const groups = new Map<string, AssistantActivityGroup<T>>()
  for (const item of items) {
    const key = item.assistantId ?? ungrouped.key
    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        label: item.assistantId
          ? (assistantNameById.get(item.assistantId) ?? 'Assistant')
          : (ungrouped.label ?? UNGROUPED_ACTIVITY_LABEL),
        items: [],
        latestAt: item.at
      }
      groups.set(key, group)
    }
    group.items.push(item)
    if (item.at > group.latestAt) group.latestAt = item.at
  }
  for (const group of groups.values()) group.items.sort((a, b) => b.at - a.at)
  return [...groups.values()].sort((a, b) => b.latestAt - a.latestAt)
}

/** One assistant's pending missed runs. */
export interface MissedRunGroup {
  /** Assistant id, or `UNGROUPED_MISSED_RUNS` for assistant-less tasks. */
  key: string
  /** Assistant name, or the neutral label used for assistant-less tasks. */
  label: string
  runs: MissedRun[]
}

/**
 * Missed runs are surfaced per assistant: one group per owning assistant, plus a
 * single group for assistant-less tasks. Newest fire first, and groups ordered by
 * their newest fire.
 */
export function groupMissedRunsByAssistant(
  runs: readonly MissedRun[],
  assistantNameById: ReadonlyMap<string, string>
): MissedRunGroup[] {
  return groupActivityByAssistant(
    runs.map((run) => ({ assistantId: run.assistantId, at: run.dueAt, run })),
    assistantNameById,
    { key: UNGROUPED_MISSED_RUNS }
  ).map((group) => ({
    key: group.key,
    label: group.label,
    runs: group.items.map((item) => item.run)
  }))
}

/** One assistant's unattended (background) runs. */
export interface BackgroundRunGroup {
  /** Assistant id, or `UNGROUPED_BACKGROUND_RUNS` for assistant-less tasks. */
  key: string
  /** Assistant name, or the neutral label used for assistant-less tasks. */
  label: string
  runs: BackgroundRun[]
}

/**
 * Unattended runs are surfaced per assistant, mirroring missed runs: one group per
 * owning assistant, plus a single group for assistant-less tasks, newest run first.
 */
export function groupBackgroundRunsByAssistant(
  runs: readonly BackgroundRun[],
  assistantNameById: ReadonlyMap<string, string>
): BackgroundRunGroup[] {
  return groupActivityByAssistant(
    runs.map((run) => ({ assistantId: run.assistantId, at: run.settledAt ?? run.startedAt, run })),
    assistantNameById,
    { key: UNGROUPED_BACKGROUND_RUNS }
  ).map((group) => ({
    key: group.key,
    label: group.label,
    runs: group.items.map((item) => item.run)
  }))
}

/** Human label for why an unattended run started. */
export function backgroundRunReasonText(reason: BackgroundRunReason): string {
  return reason === 'caught-up' ? 'Caught up after sleep' : 'Scheduled'
}

/** Human label for how an unattended run settled. */
export function backgroundRunOutcomeLabel(outcome: BackgroundRunOutcome | undefined): string {
  switch (outcome) {
    case 'completed':
      return 'Completed'
    case 'failed':
      return 'Failed'
    case 'parked':
      return 'Needs you'
    default:
      return 'Running'
  }
}

/** Status tone an unattended run's outcome wears on badges and accents. */
export function backgroundRunTone(outcome: BackgroundRunOutcome | undefined): ThreadStatusTone {
  switch (outcome) {
    case 'completed':
      return 'done'
    case 'failed':
      return 'error'
    case 'parked':
      return 'attention'
    default:
      return 'working'
  }
}

/** Whether a task row shows the missed badge. */
export function taskHasMissed(runs: readonly MissedRun[]): boolean {
  return runs.length > 0
}

/**
 * Line 2 of a task row: the next intended run for a scheduled task, else the
 * last run, else "Not scheduled". `onDemand` marks a function the user drives
 * by hand, which reads "On demand" rather than the ambiguous "Not scheduled".
 *
 * An on-demand function has no next fire to state, so it states how long ago the
 * thread last worked instead, in the same compact age ("8m") a project and
 * thread row wear. Without that the row gave the user no time at all   only the
 * word "On demand". It is last activity, not the scheduler's last-run stamp: a
 * hand-driven function is worked in its own conversation, and that is what the
 * user is asking the row about.
 */
export function taskRunLine(
  task: Pick<Thread, 'lastRunAt'> & Partial<Pick<Thread, 'lastActivity'>>,
  nextRunAt: number | null,
  now: number,
  onDemand = false
): string {
  if (onDemand) {
    const age = formatCompactAge(task.lastActivity, now)
    return age ? `On demand · ${age}` : 'On demand'
  }
  if (nextRunAt !== null) return `Next run ${describeRelativeTime(nextRunAt, now)}`
  if (task.lastRunAt !== undefined) return `Last run ${describeRelativeTime(task.lastRunAt, now)}`
  return 'Not scheduled'
}

/**
 * Line 2 of a run row: when that execution last did anything. A run is listed
 * under its task, so the task's schedule would be redundant here.
 */
export function runRowLine(run: Pick<Thread, 'lastActivity'>, now: number): string {
  return `Ran ${describeRelativeTime(run.lastActivity, now)}`
}

/**
 * The name a run or a card reports for: the task it ran, else its assistant, else a
 * neutral fallback. An assistant's fixed "Getting started" title is its authoring
 * host, not a job, so a run of it (or a missed/unattended run of it) is named for
 * the assistant instead   naming it "Getting started" made a saved assistant's runs
 * read as setup work on every notification and sidebar surface.
 */
export function assistantSubjectName(
  task: Pick<Thread, 'title' | 'assistantGettingStarted'> | null | undefined,
  assistantName: string | null | undefined,
  fallback: string
): string {
  const assistant = assistantName?.trim()
  if (!task) return assistant || fallback
  if (isAssistantSetupThread(task)) return assistant || fallback
  return task.title.trim() || assistant || fallback
}

/** How many threads an assistant row states exactly before it collapses to a chip. */
export const ASSISTANT_THREAD_COUNT_CAP = 10

/**
 * An assistant row's thread count. A count above the cap collapses to a fixed
 * `10+ threads` chip, so an assistant holding months of runs cannot widen its row;
 * the exact total stays on the row's hover card.
 */
export function assistantThreadCountLabel(count: number): string {
  if (count > ASSISTANT_THREAD_COUNT_CAP) return `${ASSISTANT_THREAD_COUNT_CAP}+ threads`
  return count === 1 ? '1 thread' : `${count} threads`
}

/**
 * How many threads an assistant holds: every task and every run under it.
 *
 * Counting executions alone read `0 runs` for an assistant that had never fired,
 * even while its task threads sat right below the row, so the row states what is
 * inside the assistant instead. The Getting started host is the assistant's
 * behavior, not a thread the user works in, so it is never counted.
 */
export function assistantThreadCount<T extends Pick<Thread, 'assistantGettingStarted'>>(
  tasks: readonly T[],
  runs: readonly unknown[]
): number {
  let count = runs.length
  for (const task of tasks) {
    if (!isAssistantSetupThread(task)) count += 1
  }
  return count
}

/**
 * The next fire an assistant row states beside its thread count, or null when the
 * scheduler will not fire this assistant at all. A paused assistant and an assistant
 * with no saved knowledge are both skipped before any slot is evaluated, so the row
 * must not advertise a time for either.
 */
export function assistantNextRunLine(
  assistant: Pick<Assistant, 'paused' | 'knowledge' | 'scheduled'>,
  nextRunAt: number | null,
  now: number
): string | null {
  if (!assistantIsScheduled(assistant)) return null
  if (nextRunAt === null || assistant.paused || !assistantKnowledgeComplete(assistant)) return null
  return `Next run ${describeRelativeTime(nextRunAt, now)}`
}

/**
 * Runs grouped by the task they run, newest first inside each group. A run
 * carries `assistantTaskId`; a task does not, so a task can never group itself.
 */
export function groupRunsByTask<T extends Pick<Thread, 'assistantTaskId' | 'createdAt'>>(
  threads: readonly T[]
): Map<string, T[]> {
  const grouped = new Map<string, T[]>()
  for (const thread of threads) {
    if (!thread.assistantTaskId) continue
    const runs = grouped.get(thread.assistantTaskId)
    if (runs) runs.push(thread)
    else grouped.set(thread.assistantTaskId, [thread])
  }
  for (const runs of grouped.values()) runs.sort((a, b) => b.createdAt - a.createdAt)
  return grouped
}

/**
 * The thread another instance is running for an assistant task: the task itself
 * when its own turn is foreign, else the task's first run that is. A run
 * executes on its own thread, so a task can be idle in this window while one of
 * its runs streams in another; this is what lets the row, and the task's own
 * conversation, offer that run's transfer.
 *
 * The predicate is passed in, not imported, so this stays pure and the caller's
 * reactive read of the foreign-run store is what drives re-evaluation.
 */
export function assistantForeignThread<T extends Pick<Thread, 'projectId' | 'id'>>(
  task: T,
  runs: readonly T[],
  isForeign: (projectId: string, threadId: string) => boolean
): T | null {
  if (isForeign(task.projectId, task.id)) return task
  return runs.find((run) => isForeign(run.projectId, run.id)) ?? null
}

/**
 * Runs grouped by the assistant they ran for, newest first inside each group. A
 * run inherits its task's `assistantId`, so a run whose task is no longer on
 * screen (an archived Getting started thread) still groups under its assistant.
 */
export function groupRunsByAssistant<
  T extends Pick<Thread, 'assistantTaskId' | 'assistantId' | 'createdAt'>
>(threads: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>()
  for (const thread of threads) {
    if (!thread.assistantTaskId || !thread.assistantId) continue
    const runs = grouped.get(thread.assistantId)
    if (runs) runs.push(thread)
    else grouped.set(thread.assistantId, [thread])
  }
  for (const runs of grouped.values()) runs.sort((a, b) => b.createdAt - a.createdAt)
  return grouped
}

/**
 * The threads an assistant renders in its own list, as one chronology:
 *
 * - every task that renders inside the assistant (a user-pinned task leaves for
 *   the Pinned section and is not part of this list);
 * - every run of those tasks, and any run whose task is no longer on screen at
 *   all (a hidden Getting started thread), so hiding a thread never hides the
 *   runs it produced.
 *
 * A task and the runs it produced are threads of the same assistant, so nothing
 * is grouped: a scheduled run can sit between two tasks, a Getting started
 * thread can fall to the bottom of the list, and the whole list then sorts by
 * last activity exactly as a project's threads do. Retention is the only thing
 * the Getting started pin does (it keeps the thread from being evicted), and it
 * does not lift the row out of its place here.
 *
 * A run whose task renders elsewhere (a pinned task, in the Pinned section)
 * stays nested under that row, so it is left out of this list.
 */
export function assistantThreadRows<T extends { id: string; assistantTaskId?: string | null }>(
  tasks: readonly T[],
  runs: readonly T[],
  renderedElsewhereTaskIds: ReadonlySet<string>
): T[] {
  const rows: T[] = [...tasks]
  for (const run of runs) {
    const taskId = run.assistantTaskId
    if (!taskId) continue
    if (renderedElsewhereTaskIds.has(taskId)) continue
    rows.push(run)
  }
  return rows
}

/**
 * How many of a task's runs the sidebar shows before offering "Show all". A
 * assistant that fires every day for a year would otherwise turn the sidebar into
 * a log, and the sidebar is a navigation surface, not a run history reader.
 */
export const TASK_RUN_PREVIEW = 3

/**
 * Whether a run has to be listed even when it falls outside the preview slice.
 *
 * A run is where an assistant actually executes, so the run is where a provider
 * failure, a scheduled retry, or a card waiting on the user lands. Those are the
 * moments the sidebar exists to report, and hiding one behind the newest three
 * rows left the task looking settled while an older run sat waiting for an answer
 * nobody could see.
 */
export function runNeedsUserAttention(run: Pick<Thread, 'status'>): boolean {
  return (
    run.status === 'failed' || run.status === 'working-paused' || run.status === 'awaiting_approval'
  )
}

/** The runs a task row renders: the newest slice, or the whole list expanded. */
export function previewRuns<T>(runs: readonly T[], expanded: boolean): T[] {
  return expanded ? [...runs] : runs.slice(0, TASK_RUN_PREVIEW)
}

/**
 * One execution problem the Issues section reports: a rate-limited retry, a run
 * waiting on the user, a failure or an interruption.
 *
 * `condition` fingerprints the occurrence the row is about, so dismissing it
 * silences exactly that occurrence and nothing else. A retry is fingerprinted by
 * its retry time and a thread problem by its status plus the dispatch it belongs
 * to, which means the next attempt or the next run raises the issue again on its
 * own instead of the row staying hidden for good.
 */
export interface RunIssue {
  /** `${threadId}:${kind}`, which is what the row is keyed by. */
  id: string
  task: Thread
  kind: string
  detail: string
  condition: string
}

/** Identity of a run problem's dismissal notice, scoped to the thread and kind. */
export function runIssueNoticeId(issueId: string): string {
  return `assistantRunIssue:${issueId}`
}

/**
 * The task row icon key: a custom icon when the task carries one, otherwise the
 * Hammer for an assistant's knowledge ("Getting started") thread, otherwise a run
 * mark for one execution of a task, otherwise the plain task clock. The
 * generic assistant robot is deliberately gone.
 */
export function taskRowIconKey(
  task: Pick<Thread, 'assistantIconType' | 'assistantGettingStarted' | 'assistantTaskId'>
): 'custom' | 'knowledge' | 'run' | 'task' {
  if (task.assistantIconType) return 'custom'
  if (task.assistantTaskId) return 'run'
  return task.assistantGettingStarted === true ? 'knowledge' : 'task'
}

/**
 * Fence tag or leading body line naming a block as a knowledge: `knowledge`,
 * `knowledge`, `knowledge`, `how to`, each optionally followed by `: <title>` or
 * `- <title>`. A trailing `.md` or other word is rejected.
 */
/** The fence tag that opens a knowledge block: `knowledge`, or `knowledge: <title>`. */
const KNOWLEDGE_TAG = /^knowledge(?:[ \t]*[-:][^\n]*)?$/i

/** A leading `knowledge` marker line inside a block, e.g. `knowledge: Slack digest`. */
const KNOWLEDGE_MARKER_LINE = /^[ \t]*knowledge\b[ \t]*(?:[-:][ \t]*[^\n]*)?$/

/** A fence line: indent, a backtick run of 3+, and an optional tag (no backticks). */
const FENCE_LINE = /^[ \t]*(`{3,})[ \t]*([^`]*)$/

interface FenceLine {
  /** Index of the fence line in the message. */
  index: number
  /** Backtick run length   a closing fence must be at least this long. */
  length: number
  /** Everything after the backticks, trimmed; empty for an untagged fence. */
  tag: string
}

/** Every fence line in the message, in order. */
function collectFences(lines: readonly string[]): FenceLine[] {
  const fences: FenceLine[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = FENCE_LINE.exec(lines[index] ?? '')
    if (!match) continue
    fences.push({
      index,
      length: (match[1] ?? '').length,
      tag: (match[2] ?? '').trim()
    })
  }
  return fences
}

/** The first non-blank line of a block body, or null when the body is blank. */
function firstNonEmptyLine(lines: readonly string[]): string | null {
  for (const line of lines) {
    if (line.trim() !== '') return line
  }
  return null
}

/** Drop a leading marker line so a block's body is content only. */
function stripLeadingMarker(body: string, matchesMarker: (line: string) => boolean): string {
  const lines = body.split('\n')
  const start = lines.findIndex((line) => line.trim() !== '')
  if (start === -1) return ''
  const content = matchesMarker(lines[start]) ? lines.slice(start + 1) : lines.slice(start)
  return content.join('\n').trim()
}

/**
 * The newest fenced block whose opening tag   or whose first body line   the
 * caller recognises, or null when the text holds none. Tagged inner fences are
 * tracked as nesting, so a block that carries its own code examples is read
 * whole; only an untagged fence at the outer depth closes it. The returned body
 * has its leading marker line stripped.
 */
function newestTaggedBlock(
  text: string,
  matchesTag: (tag: string) => boolean,
  matchesMarker: (line: string) => boolean
): string | null {
  const lines = text.split('\n')
  const fences = collectFences(lines)

  let lastOpening: FenceLine | null = null
  for (const fence of fences) {
    if (matchesTag(fence.tag)) {
      lastOpening = fence
      continue
    }
    const head = firstNonEmptyLine(lines.slice(fence.index + 1))
    if (head !== null && matchesMarker(head)) lastOpening = fence
  }
  if (!lastOpening) return null
  const open = lastOpening

  let depth = 1
  for (const fence of fences) {
    if (fence.index <= open.index) continue
    if (fence.length < open.length) continue
    if (fence.tag !== '') {
      // A tagged fence is an inner opening (a nested example), not the close.
      depth += 1
      continue
    }
    depth -= 1
    if (depth > 0) continue
    return stripLeadingMarker(lines.slice(open.index + 1, fence.index).join('\n'), matchesMarker)
  }
  return null
}

/**
 * The knowledge draft inside one assistant message, or null when it holds none.
 *
 * The authoring contract asks for a fence tagged `knowledge`, but a model also
 * opens a bare fence and starts the body with a `knowledge: <title>` line, so both
 * shapes are accepted. The newest knowledge block in the text wins, and a leading
 * marker line is stripped so the saved knowledge is instructions only.
 *
 * A knowledge is a step-by-step instruction set, so it often carries its own code
 * fences (a command to run, a payload to post). Matching the block to its first
 * closing fence would silently truncate it there, so tagged inner fences are
 * tracked as nesting and only an untagged fence at the outer depth closes the
 * block. Prose written after the block is left out of the saved knowledge.
 */
export function extractKnowledgeDraft(text: string): string | null {
  const draft = newestTaggedBlock(
    text,
    (tag) => KNOWLEDGE_TAG.test(tag),
    (line) => KNOWLEDGE_MARKER_LINE.test(line)
  )
  return draft || null
}

/**
 * Which machinery block a fence opens: the knowledge the agent wrote, the plan it
 * has to act on, or neither.
 */
function taggedBlockKind(lines: readonly string[], fence: FenceLine): 'knowledge' | 'plan' | null {
  if (KNOWLEDGE_TAG.test(fence.tag)) return 'knowledge'
  if (ASSISTANT_TAG.test(fence.tag)) return 'plan'
  const head = firstNonEmptyLine(lines.slice(fence.index + 1))
  if (head === null) return null
  if (KNOWLEDGE_MARKER_LINE.test(head)) return 'knowledge'
  if (ASSISTANT_MARKER_LINE.test(head)) return 'plan'
  return null
}

/** The fence that closes one block, tracking tagged inner fences as nesting. */
function closingFenceFor(fences: readonly FenceLine[], open: FenceLine): FenceLine | null {
  let depth = 1
  for (const fence of fences) {
    if (fence.index <= open.index) continue
    if (fence.length < open.length) continue
    if (fence.tag !== '') {
      depth += 1
      continue
    }
    depth -= 1
    if (depth === 0) return fence
  }
  return null
}

/**
 * One assistant message as the user should read it.
 *
 * The agent drafts in two fenced blocks that are machinery, not conversation:
 * the knowledge it wrote for the assistant, and the plan the app has to act on.
 * Both are the recap card's payload, and the card states them properly: the
 * instructions as the document they are, the plan as the name, the clock, the
 * connections and the reporting agreement in plain language. So neither block is
 * conversation, and neither is drawn in the transcript.
 *
 * They used to be drawn there. The knowledge arrived as a monospaced wall inside
 * a horizontally scrolling code block and the plan as a raw JSON dump under a
 * `ASSISTANT` fence label, so the person reading the thread was handed the app's
 * own wire format and asked to approve it. This runs on every text the transcript
 * shows in an authoring conversation   the turn's closing statement and each step
 * of its working trace   so the two blocks cannot reach the reader through
 * another path.
 *
 * Everything else, the prose the agent wrote around the blocks, is untouched.
 */
export function assistantDisplayText(text: string): string {
  const lines = text.split('\n')
  const fences = collectFences(lines)
  const out: string[] = []
  let index = 0
  while (index < lines.length) {
    const fence = fences.find((entry) => entry.index === index)
    const kind = fence ? taggedBlockKind(lines, fence) : null
    const close = fence && kind ? closingFenceFor(fences, fence) : null
    if (!fence || !kind || !close) {
      out.push(lines[index] ?? '')
      index += 1
      continue
    }
    // The block is the card's, not the transcript's: skip the fence and its body.
    index = close.index + 1
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * The newest knowledge draft across assistant messages, newest message first.
 * Messages are given as plain text so this stays free of thread plumbing.
 */
export function latestKnowledgeDraft(assistantTexts: readonly string[]): string | null {
  for (let index = assistantTexts.length - 1; index >= 0; index -= 1) {
    const draft = extractKnowledgeDraft(assistantTexts[index] ?? '')
    if (draft) return draft
  }
  return null
}

/** Overall state passed to the shared thread hover popover. */
export type TaskPopoverState =
  | 'unread'
  | 'temporary-unread'
  | 'read'
  | 'todo'
  | 'completed'
  | 'working'
  | 'working-paused'
  | 'spec'
  | 'approval'
  | 'error'
  | 'scheduled'

/**
 * Assistant tasks reuse the regular thread hover popover, which takes an
 * overall state rather than a status. The mapping mirrors the thread row's own
 * badge priority: unread only for a completed run nobody has opened, then the
 * status policy's tone, so a parked or failed run reads as what it is waiting on.
 */
export function taskPopoverState(
  task: Pick<Thread, 'status' | 'read' | 'dispatchOrigin'>
): TaskPopoverState {
  if (!isGroupDispatchedRun(task) && settledThreadReadsUnread(task, task.read)) return 'unread'
  switch (threadStatusPolicy(task.status).tone) {
    case 'working':
      return 'working'
    case 'working-paused':
      return 'working-paused'
    case 'attention':
      return 'approval'
    case 'spec':
      return 'spec'
    case 'error':
      return 'error'
    case 'done':
      return 'completed'
    default:
      return 'todo'
  }
}

// ─── How-to sections ──────────────────────────────────────────────────────

/** A markdown heading: one to six `#`, then the title. */
const MARKDOWN_HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*$/

/**
 * Whether a line reads as a section title in the knowledge's own style: no leading
 * space, no list or sentence punctuation at the end, and uppercase throughout.
 * Lowercase is tolerated inside parentheses, so `DRAIN PROCEDURE (0600 and
 * 1800)` is recognised while `1. Window: for 1800, local today 06:00` is not.
 */
function isCapsTitle(line: string): boolean {
  if (line.length < 3 || line.length > 80) return false
  if (line !== line.trim()) return false
  if (/[.!?:;,]$/.test(line)) return false
  if (/^[-*+]\s/.test(line) || /^\d+[.)]\s/.test(line)) return false
  const bare = line.replace(/\([^)]*\)/g, ' ')
  if (!/[A-Z]/.test(bare)) return false
  return /^[A-Z0-9 '&/.,:_-]+$/.test(bare)
}

/** One foldable section of an authored knowledge. */
export interface KnowledgeSection {
  /** Index-based key, stable across a re-parse of the same document. */
  id: string
  /** Raw heading line as it appears in the source; empty for a heading-less doc. */
  heading: string
  /** Display title with markdown markers stripped. */
  title: string
  body: string
}

/**
 * Split an authored knowledge into foldable sections.
 *
 * The authoring agent writes either markdown headings or ALL-CAPS title lines,
 * and both are recognised so the panel can render one section at a time. Lines
 * inside a fenced code block are never treated as headings. A knowledge with no
 * headings becomes a single section whose heading is empty, so serializing it
 * back round-trips the source.
 */
export function parseKnowledgeSections(markdown: string): KnowledgeSection[] {
  const sections: KnowledgeSection[] = []
  let heading: string | null = null
  let title = ''
  let body: string[] = []
  let inFence = false
  let fenceMarker = ''

  const flush = (): void => {
    const trimmed = body.join('\n').trim()
    if (heading === null) {
      if (trimmed) {
        sections.push({
          id: `section-${sections.length}`,
          heading: '',
          title: 'Overview',
          body: trimmed
        })
      }
      return
    }
    sections.push({ id: `section-${sections.length}`, heading, title, body: trimmed })
  }

  for (const line of markdown.split('\n')) {
    const fence = /^[ \t]*(`{3,})/.exec(line)
    if (fence) {
      const marker = fence[1] ?? ''
      if (!inFence) {
        inFence = true
        fenceMarker = marker
      } else if (marker.length >= fenceMarker.length) {
        inFence = false
        fenceMarker = ''
      }
      body.push(line)
      continue
    }

    if (!inFence) {
      const markdownHeading = MARKDOWN_HEADING.exec(line)
      if (markdownHeading) {
        flush()
        heading = line
        title = (markdownHeading[2] ?? '').trim()
        body = []
        continue
      }
      if (isCapsTitle(line)) {
        flush()
        heading = line
        title = line
        body = []
        continue
      }
    }

    body.push(line)
  }
  flush()

  if (sections.length === 1 && sections[0]?.heading === '') {
    sections[0] = { ...sections[0], title: 'Instructions' }
  }
  return sections
}

/** Reassemble sections into the knowledge markdown that gets persisted. */
export function serializeKnowledgeSections(sections: readonly KnowledgeSection[]): string {
  return sections
    .map((section) => {
      const body = section.body.trim()
      if (!section.heading) return body
      return body ? `${section.heading}\n${body}` : section.heading
    })
    .filter((part) => part.length > 0)
    .join('\n\n')
}

// ─── Personality ──────────────────────────────────────────────────────────

/**
 * Whether a section is the assistant's personality.
 *
 * How an assistant behaves used to be a field of its own. It is now the first
 * section of its knowledge, so every surface that treats it specially (the panel
 * that edits it above the rest, the recap card that shows it first) recognises it
 * by its title rather than by a second copy of the value.
 */
export function isPersonalitySection(section: Pick<KnowledgeSection, 'title'>): boolean {
  return section.title.trim().toLowerCase() === ASSISTANT_PERSONALITY_SECTION_TITLE.toLowerCase()
}

/** The assistant's personality as its knowledge carries it, or an empty string. */
export function readKnowledgePersonality(knowledge: string): string {
  const section = parseKnowledgeSections(knowledge).find(isPersonalitySection)
  return section?.body.trim() ?? ''
}

/**
 * The knowledge with its personality section set to `personality`.
 *
 * A document that already carries the section has it rewritten in place, so the
 * order the agent wrote stays as it is. One that does not gets it at the top, where
 * the panel shows it and where the authoring contract asks the agent to write it. A
 * document with no headings of its own takes an `Instructions` boundary first, so
 * the personality stays one section instead of owning everything under it.
 *
 * An empty personality leaves just the heading, so the section survives as an empty
 * one the user can fill in later instead of disappearing from the panel.
 */
export function withKnowledgePersonality(knowledge: string, personality: string): string {
  const sections = parseKnowledgeSections(knowledge)
  const body = personality.trim()
  const index = sections.findIndex(isPersonalitySection)
  if (index >= 0) {
    return serializeKnowledgeSections(
      sections.map((section, position) => (position === index ? { ...section, body } : section))
    )
  }
  if (!body) return knowledge
  // A heading-less document is one unheaded section, so it needs the boundary the
  // shared helper adds; anything else already opens with a heading of its own.
  if (sections.length === 1 && !sections[0]?.heading) {
    return assistantPersonalityDocument(body, knowledge)
  }
  return serializeKnowledgeSections([
    {
      id: 'personality',
      heading: ASSISTANT_PERSONALITY_HEADING,
      title: ASSISTANT_PERSONALITY_SECTION_TITLE,
      body
    },
    ...sections
  ])
}

/**
 * Every row of the behaviour card: the personality first, then what it knows.
 *
 * The personality is always shown, even when the document does not carry it yet,
 * so an assistant that predates it still has a row to fill in. Any authored
 * personality section is folded into that first row rather than drawn twice.
 */
export function assistantKnowledgeSections(knowledge: string): KnowledgeSection[] {
  return [
    {
      id: 'personality',
      heading: ASSISTANT_PERSONALITY_HEADING,
      title: ASSISTANT_PERSONALITY_SECTION_TITLE,
      body: readKnowledgePersonality(knowledge)
    },
    ...parseKnowledgeSections(knowledge).filter((section) => !isPersonalitySection(section))
  ]
}

// ─── The agent's structured assistant plan ──────────────────────────────────

/** Fence tag naming a machine-readable assistant plan. */
const ASSISTANT_TAG = /^assistant(?:[-_ ]?plan)?(?:[ \t]*[-:][^\n]*)?$/i

/** A leading `assistant` marker line inside a plain fence. */
const ASSISTANT_MARKER_LINE = /^[ \t]*assistant(?:[-_ ]?plan)?\b[ \t]*(?:[-:][ \t]*[^\n]*)?$/i

const CADENCE_PATTERNS: ReadonlyArray<readonly [RegExp, ScheduleCadence]> = [
  [/^(?:once|one[- ]?off|one[- ]?time)$/, 'once'],
  [/^(?:hourly|every hour|each hour)$/, 'hourly'],
  [/^(?:weekdays?|every weekday|business days?)$/, 'weekdays'],
  [/^(?:weekly|every week|week)$/, 'weekly'],
  [/^(?:monthly|every month|each month|month)$/, 'monthly'],
  [/^(?:daily|every day|each day|day)$/, 'daily']
]

const WEEKDAY_NAMES: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:sun|sunday)$/, 0],
  [/^(?:mon|monday)$/, 1],
  [/^(?:tue|tues|tuesday)$/, 2],
  [/^(?:wed|wednesday)$/, 3],
  [/^(?:thu|thur|thurs|thursday)$/, 4],
  [/^(?:fri|friday)$/, 5],
  [/^(?:sat|saturday)$/, 6]
]

/** The structured plan the authoring agent emits alongside the knowledge. */
export type AssistantPlanDraft = AssistantPlan

/** Normalise one time to `HH:mm`, accepting `8`, `8:30`, `8am`, `8:30 pm`, `18:00`. */
export function parsePlanTime(raw: string): string | null {
  const match = /^(\d{1,2})(?::(\d{2}))?[ \t]*(am|pm)?\.?$/i.exec(raw.trim())
  if (!match) return null
  let hours = Number(match[1])
  const minutes = Number(match[2] ?? 0)
  const meridiem = match[3]?.toLowerCase()
  if (minutes > 59) return null
  if (meridiem === 'pm' && hours < 12) hours += 12
  if (meridiem === 'am' && hours === 12) hours = 0
  if (hours > 23) return null
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

/** The cadence a free-text schedule phrase names, or null. */
function scanCadence(value: string): ScheduleCadence | null {
  const normalized = value.toLowerCase().trim()
  for (const [pattern, cadence] of CADENCE_PATTERNS) {
    if (pattern.test(normalized)) return cadence
  }
  if (/\bweekday/.test(normalized)) return 'weekdays'
  if (/\bweek\b/.test(normalized)) return 'weekly'
  if (/\bmonths?\b|\bmonthly\b/.test(normalized)) return 'monthly'
  if (/\bhour/.test(normalized)) return 'hourly'
  if (/\b(?:day|daily)\b/.test(normalized)) return 'daily'
  return null
}

/** The day of the month a free-text phrase names ("the 15th", "day 15"), or null. */
function scanDayOfMonth(value: string): number | null {
  const ordinal = /\b(\d{1,2})(?:st|nd|rd|th)\b/i.exec(value)
  if (ordinal) {
    const day = parseDayOfMonth(ordinal[1])
    if (day !== null) return day
  }
  const named = /\bday\s+(\d{1,2})\b/i.exec(value)
  return named ? parseDayOfMonth(named[1]) : null
}

/** Every `HH:mm` time a free-text value carries, ascending and de-duplicated. */
function scanTimes(value: string): string[] {
  const found: string[] = []
  for (const match of value.matchAll(/\b(\d{1,2}(?::\d{2})?[ \t]*(?:am|pm)?)\b/gi)) {
    const time = parsePlanTime(match[1] ?? '')
    if (time && !found.includes(time)) found.push(time)
  }
  return found.sort()
}

/** Split a comma/semicolon/`and`-separated list into trimmed entries. */
function splitList(value: string): string[] {
  return value
    .split(/[,;]|\band\b/i)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

/** Weekday index for a name or abbreviation, or null for anything else. */
function weekdayIndex(value: string): number | null {
  const token = value.toLowerCase().trim()
  for (const [pattern, index] of WEEKDAY_NAMES) {
    if (pattern.test(token)) return index
  }
  return null
}

/** Assemble the schedule a plan's fields describe, or null when they cannot. */
function buildPlanSchedule(
  cadence: ScheduleCadence | null,
  times: readonly string[],
  weekdays: readonly number[],
  dayOfMonth: number | null
): AssistantSchedule | null {
  if (!cadence && times.length === 0 && weekdays.length === 0 && dayOfMonth === null) return null
  const sortedTimes = [...times].sort()
  const isWeekdaySet =
    weekdays.length === 5 && [1, 2, 3, 4, 5].every((day) => weekdays.includes(day))
  let resolved: ScheduleCadence = cadence ?? 'daily'
  if (!cadence && weekdays.length > 0) resolved = isWeekdaySet ? 'weekdays' : 'weekly'
  if (cadence === 'daily' && weekdays.length > 0) resolved = isWeekdaySet ? 'weekdays' : 'weekly'
  if (!cadence && dayOfMonth !== null) resolved = 'monthly'
  if (resolved === 'once') return null
  if (resolved === 'hourly') return { cadence: 'hourly', times: [] }
  if (sortedTimes.length === 0) return null
  if (resolved === 'monthly') {
    if (dayOfMonth === null) return null
    return { cadence: 'monthly', times: sortedTimes, dayOfMonth }
  }
  if (resolved === 'weekly') {
    return {
      cadence: 'weekly',
      times: sortedTimes,
      ...(weekdays.length > 0 ? { weekdays: [...weekdays].sort((a, b) => a - b) } : {})
    }
  }
  return { cadence: resolved, times: sortedTimes }
}

/**
 * Read one `key: value` plan block   the tolerant fallback for a draft written
 * before the JSON plan contract, or by a model that ignored it. Unknown keys
 * are ignored rather than rejected, so an explanatory line does not break the
 * plan. The strict JSON schema in `$shared/assistant-plan` is the primary shape.
 */
export function parseAssistantPlan(body: string): AssistantPlanDraft | null {
  let cadence: ScheduleCadence | null = null
  let dayOfMonth: number | null = null
  const times: string[] = []
  const weekdays: number[] = []
  const connections: AssistantPlanConnection[] = []
  let delivery: AssistantPlan['delivery'] = null
  let timeliness = ''
  let impact = ''
  let sawAnything = false

  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('//')) continue
    const separator = line.indexOf(':')
    const key = (separator === -1 ? line : line.slice(0, separator)).trim().toLowerCase()
    const value = separator === -1 ? '' : line.slice(separator + 1).trim()
    if (!value) continue

    if (
      ['connections', 'connection', 'services', 'service', 'tools', 'integrations'].includes(key)
    ) {
      for (const name of splitList(value)) connections.push({ name })
      sawAnything = true
      continue
    }
    if (['weekdays', 'days'].includes(key)) {
      for (const entry of splitList(value)) {
        const index = weekdayIndex(entry)
        if (index !== null && !weekdays.includes(index)) weekdays.push(index)
      }
      sawAnything = true
      continue
    }
    if (['times', 'time', 'at'].includes(key)) {
      for (const entry of splitList(value)) {
        const time = parsePlanTime(entry)
        if (time && !times.includes(time)) times.push(time)
      }
      for (const time of scanTimes(value)) {
        if (!times.includes(time)) times.push(time)
      }
      sawAnything = true
      continue
    }
    if (['dayofmonth', 'day-of-month', 'monthday', 'month-day', 'day', 'date'].includes(key)) {
      const day = parseDayOfMonth(value) ?? scanDayOfMonth(value)
      if (day !== null) dayOfMonth = day
      sawAnything = true
      continue
    }
    if (['cadence', 'frequency', 'schedule', 'recurrence'].includes(key)) {
      cadence = scanCadence(value) ?? cadence
      const day = scanDayOfMonth(value)
      if (day !== null) dayOfMonth = day
      for (const time of scanTimes(value)) {
        if (!times.includes(time)) times.push(time)
      }
      sawAnything = true
      continue
    }
    if (['delivery', 'channel', 'deliver', 'deliver-to', 'notify', 'notification'].includes(key)) {
      // The value may name a destination too ("slack #eng-alerts"). The channel
      // is the first token; the rest, when the channel takes one, is the target.
      const [head, ...rest] = value.split(/[\s,]+/)
      const target = rest.join(' ').trim()
      const candidate = normalizePlanDelivery({
        channel: head ?? '',
        ...(target ? { target } : {})
      })
      if (candidate) delivery = candidate
      sawAnything = true
      continue
    }
    if (['timeliness', 'urgency', 'when'].includes(key)) {
      timeliness = value
      sawAnything = true
      continue
    }
    if (['impact', 'scope', 'magnitude', 'reach'].includes(key)) {
      impact = value
      sawAnything = true
      continue
    }
  }

  if (!sawAnything) return null
  return {
    // The prose fallback reads the schedule and the connections only: a name or a
    // clock the user named travel in the plan's JSON, where they are unambiguous.
    name: null,
    scheduled: null,
    scheduleName: null,
    schedule: buildPlanSchedule(cadence, times, weekdays, dayOfMonth),
    connections: [
      ...new Map(connections.map((entry) => [entry.name.toLowerCase(), entry])).values()
    ],
    delivery,
    priority: normalizePlanPriority({ timeliness, impact })
  }
}

/**
 * The assistant plan inside one assistant message, or null when it holds none.
 * The plan is JSON matching `ASSISTANT_PLAN_JSON_SCHEMA`; a `key: value` body is
 * still read as a fallback so an older or non-conforming draft can commit.
 */
export function extractAssistantPlanDraft(text: string): AssistantPlanDraft | null {
  const body = newestTaggedBlock(
    text,
    (tag) => ASSISTANT_TAG.test(tag),
    (line) => ASSISTANT_MARKER_LINE.test(line)
  )
  if (!body) return null
  return parseAssistantPlanJson(body) ?? parseAssistantPlan(body)
}

/** The newest assistant plan across assistant messages, newest message first. */
export function latestAssistantPlanDraft(
  assistantTexts: readonly string[]
): AssistantPlanDraft | null {
  for (let index = assistantTexts.length - 1; index >= 0; index -= 1) {
    const draft = extractAssistantPlanDraft(assistantTexts[index] ?? '')
    if (draft) return draft
  }
  return null
}

// ─── Authoring confirmation ───────────────────────────────────────────────

/**
 * A plain, unambiguous "yes" and nothing else. The authoring agent asks the
 * user to confirm the assistant recap, and this is the typed spelling of that
 * go-ahead   it must never match a message that also carries an instruction, so
 * only a short, whole-message confirmation counts.
 */
const ASSISTANT_CONFIRMATION =
  /^(?:yes|y|yeah|yep|yup|sure|ok|okay|k|go ahead|go for it|do it|save it|save|looks good|looks great|sounds good|that works|perfect|great|nice|confirm|confirmed|approve|approved|ship it|lgtm|👍)$/

/** Whether a user message is a plain go-ahead for the pending assistant recap. */
export function isAssistantConfirmation(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[\s.!?,]+$/u, '')
    .trim()
  if (!normalized || normalized.length > 32) return false
  return ASSISTANT_CONFIRMATION.test(normalized)
}

/**
 * What an assistant still needs before it can run: a knowledge, a model set, or both.
 * Null means it is ready. Drives the amber badge on every assistant surface, so
 * the sidebar and the panel never disagree about what is missing.
 */
export function assistantGap(assistant: Pick<Assistant, 'knowledge' | 'agents'>): string | null {
  const missing: string[] = []
  if (!assistantKnowledgeComplete(assistant)) missing.push('a knowledge')
  if (!assistantAgentsComplete(assistant)) missing.push('a model')
  if (missing.length === 0) return null
  return `Needs ${missing.join(' and ')}`
}

// ─── Hand-off ─────────────────────────────────────────────────────────────

/**
 * The context summary that seeds a project fork, so the project thread continues
 * with the assistant's instructions and the task's last run in view.
 */
export function handoffSummary(
  task: Pick<Thread, 'title' | 'lastRunAt'>,
  assistant: Pick<Assistant, 'name' | 'knowledge'> | null
): string {
  const lines = [
    `Handed off from Assistant View on ${formatDateTime(Date.now())}.`,
    `Task: ${task.title}`
  ]
  if (assistant) lines.push(`Assistant: ${assistant.name}`)
  const knowledge = assistant?.knowledge?.trim()
  if (knowledge) lines.push('', 'Assistant behavior:', knowledge)
  if (task.lastRunAt !== undefined) {
    lines.push('', `Last scheduled run: ${formatDateTime(task.lastRunAt)}`)
  }
  return lines.join('\n')
}

// ─── Connections ──────────────────────────────────────────────────────────

/** How an assistant connection resolves against the app utility library. */
export type ConnectionStatus = 'ready' | 'disabled' | 'incomplete' | 'needs-setup'

export interface ConnectionView {
  connection: AssistantConnection
  /** The library utility this connection resolves to, or null when missing. */
  utility: UtilityDefinition | null
  /**
   * The library entry it resolved to, whether a registry utility or a
   * harness-discovered capability, or null when the library does not carry it.
   */
  entry: ConnectionLibraryEntry | null
  status: ConnectionStatus
  /** Short reason shown under the row when the status is not `ready`. */
  detail: string
}

/**
 * A connection whose setup the user handed to an agent.
 *
 * The setup runs as its own thread of the assistant, so the panel opens it
 * instead of running anything here: the thread carries the request, shows the
 * work, and takes the steering and the credentials the capability needs.
 */
export interface ConnectionSetupRequest {
  /** The assistant the setup thread belongs to. */
  assistantId: string
  /** The connection's label, which titles the setup thread. */
  label: string
  /**
   * What the authoring agent recorded about this capability, or an empty string
   * when it recorded nothing and the user writes the request themselves.
   */
  request: string
}

/** Lowercase alphanumeric form used for name matching. */
const normalizeName = normalizeConnectionName

/** Whether a connection label names a library utility. */
function matchesUtility(label: string, utility: UtilityDefinition): boolean {
  return [utility.name, utility.id].some((candidate) => connectionNamesOverlap(candidate, label))
}

/** The `{env:NAME}` references an MCP utility declares in its environment/headers. */
function declaredSecretNames(utility: UtilityDefinition): string[] {
  if (utility.kind !== 'mcp') return []
  const names = new Set<string>()
  const collect = (record: Record<string, string> | undefined): void => {
    for (const value of Object.values(record ?? {})) {
      for (const match of value.matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
        if (match[1]) names.add(match[1])
      }
    }
  }
  collect(utility.config.environment)
  collect(utility.config.headers)
  return [...names]
}

/** An obvious hole in a utility's own configuration, or null when it looks set. */
function utilityConfigGap(utility: UtilityDefinition): string | null {
  switch (utility.kind) {
    case 'mcp':
      if (!utility.config.command && !utility.config.url) return 'No server command or URL'
      return null
    case 'provider':
      if (!utility.config.providerId) return 'No provider selected'
      return null
    case 'computer_use':
      if (!utility.config.backend) return 'No backend configured'
      return null
    case 'skill':
      if (!utility.config.instructions.trim()) return 'No instructions written'
      return null
    case 'web_search':
    case 'web_fetch':
      if (utility.config.provider === 'custom' && !utility.config.endpoint) {
        return 'No endpoint configured'
      }
      return null
    default:
      return null
  }
}

/**
 * Resolve an assistant's connections against the connection library so the panel
 * can show what is actually ready. The library is the same union the Utilities
 * page renders   registry utilities plus the MCP servers and skills a harness
 * discovers   so a connection that points at a discovered capability resolves
 * instead of reading as missing. A connection the library does not carry, or one
 * that is switched off or half-configured, is surfaced as needing setup rather
 * than rendered as a working connection.
 */
export function resolveConnections(
  connections: readonly AssistantConnection[],
  catalog: UtilityCatalog | null,
  capabilities: AgentCapabilityCatalog | null = null
): ConnectionView[] {
  const library = buildConnectionLibrary(catalog, capabilities)
  return connections.map((connection) => {
    const entry = findConnectionEntry(library, connection)
    if (!entry) {
      return {
        connection,
        utility: null,
        entry: null,
        status: 'needs-setup',
        detail: 'Not in your utility library yet'
      }
    }
    if (!entry.enabled) {
      return {
        connection,
        utility: entry.utility,
        entry,
        status: 'disabled',
        detail: 'Switched off in Utilities'
      }
    }
    // A harness-discovered capability has no registry config to inspect, so it
    // is ready once it is switched on and carries a usable transport.
    if (!entry.utility) {
      if (entry.kind === 'mcp' && !entry.capability?.detail?.trim()) {
        return {
          connection,
          utility: null,
          entry,
          status: 'incomplete',
          detail: 'No server command or URL'
        }
      }
      return { connection, utility: null, entry, status: 'ready', detail: 'Ready' }
    }
    const utility = entry.utility
    const gap = utilityConfigGap(utility)
    if (gap) return { connection, utility, entry, status: 'incomplete', detail: gap }
    const stored = new Set(
      utility.credentials
        .map((credential) => credential.environmentVariable)
        .filter((name): name is string => Boolean(name))
    )
    const missing = declaredSecretNames(utility).filter((name) => !stored.has(name))
    if (missing.length > 0) {
      return {
        connection,
        utility,
        entry,
        status: 'incomplete',
        detail: `Needs ${missing.join(', ')}`
      }
    }
    return { connection, utility, entry, status: 'ready', detail: 'Ready' }
  })
}

/**
 * Fold the connections a plan names into an assistant's connection list. An entry
 * that carries a `utilityId` links straight to that utility; otherwise the
 * name is matched against the library. A connection the library does not carry
 * stays as a required connection, which the panel renders as needing setup. An
 * entry already covered   by label, or by the utility it resolves to   is not
 * duplicated, and a plain string is accepted as shorthand for `{ name }`.
 *
 * A plan may also carry a `setup` prompt for a connection the agent could not
 * install itself. That prompt lands on the connection so the panel can seed the
 * assisted setup thread's request with it, and a later plan that refines it
 * wins.
 */
export function connectionsFromPlan(
  entries: readonly (string | AssistantPlanConnection)[],
  existing: readonly AssistantConnection[],
  utilities: readonly UtilityDefinition[]
): AssistantConnection[] {
  const merged = [...existing]
  const indexOfCover = (label: string, utilityId: string | null): number => {
    const needle = normalizeName(label)
    return merged.findIndex((connection) => {
      if (utilityId !== null && connection.utilityId === utilityId) return true
      return [connection.label, connection.utilityId.replace(/^required:/, '')]
        .map(normalizeName)
        .some((candidate) => candidate === needle)
    })
  }
  for (const raw of entries) {
    const entry = typeof raw === 'string' ? { name: raw } : raw
    const label = entry.name.trim()
    if (!label) continue
    const setup = entry.setup?.trim() ?? ''
    const byId = entry.utilityId
      ? (utilities.find((candidate) => candidate.id === entry.utilityId) ?? null)
      : null
    const utility = byId ?? utilities.find((candidate) => matchesUtility(label, candidate)) ?? null
    const covered = indexOfCover(label, utility?.id ?? null)
    if (covered >= 0) {
      const existingConnection = merged[covered]
      if (setup && existingConnection) {
        merged[covered] = { ...existingConnection, setup }
      }
      continue
    }
    merged.push(
      utility
        ? {
            utilityId: utility.id,
            label: utility.name,
            kind: utility.kind,
            ...(setup ? { setup } : {})
          }
        : {
            utilityId: `required:${normalizeName(label)}`,
            label,
            required: true,
            ...(setup ? { setup } : {})
          }
    )
  }
  return merged
}

export interface AssistantTagCandidateInput {
  assistants: readonly Assistant[]
  /** The Assistant tab's threads: tasks, runs and Getting started conversations. */
  threads: readonly Thread[]
  /** The composer's own thread, which has nothing to tell itself. */
  excludeThreadId?: string
  /** Stored icon images by assistant id, so a tag draws the assistant's own icon. */
  assistantIcons?: ReadonlyMap<string, string>
}

/**
 * What the Assistant tab's composers offer behind an `@`.
 *
 * Assistants come first, then their threads newest-first, because a message
 * usually points at a thread and the assistant beside it is the group that
 * thread belongs to. A candidate carries only ids, names and the mark it wears:
 * the token a pick inserts is the id, and the agent tails the thread for the
 * content.
 *
 * The list is unbounded on purpose. It is both what the menu filters and what
 * the composer resolves a badge through, so a tag restored from a draft keeps
 * its thread's title instead of falling back to a raw id.
 */
export function buildAssistantTagCandidates({
  assistants,
  threads,
  excludeThreadId,
  assistantIcons
}: AssistantTagCandidateInput): ComposerAssistantTag[] {
  const assistantById = new Map(assistants.map((assistant) => [assistant.id, assistant]))
  const candidates: ComposerAssistantTag[] = []

  for (const assistant of assistants) {
    const threadCount = threads.filter((thread) => thread.assistantId === assistant.id).length
    candidates.push({
      kind: 'assistant',
      id: assistant.id,
      name: assistant.name,
      detail: threadCount === 1 ? 'Assistant · 1 thread' : `Assistant · ${threadCount} threads`,
      iconHtml: assistantTagIconHtml(assistant, assistantIcons?.get(assistant.id)),
      color: assistantAccentColor(assistant),
      keywords: ['assistant', 'assistants']
    })
  }

  const orderedThreads = [...threads].sort((left, right) => right.lastActivity - left.lastActivity)
  for (const thread of orderedThreads) {
    if (thread.id === excludeThreadId) continue
    const assistant = thread.assistantId ? assistantById.get(thread.assistantId) : undefined
    const kindLabel = thread.assistantTaskId
      ? 'Run'
      : isAssistantSetupThread(thread)
        ? 'Getting started'
        : 'Task'
    candidates.push({
      kind: 'thread',
      id: thread.id,
      name: thread.title.trim() || 'Untitled thread',
      detail: assistant ? `${kindLabel} · ${assistant.name}` : kindLabel,
      // A thread is identified by the assistant it belongs to, not by the work
      // item: an assistant-less task has no icon of its own to draw.
      iconHtml: assistantTagIconHtml(assistant ?? {}, assistantIcons?.get(assistant?.id ?? '')),
      color: assistantAccentColor(assistant ?? {}),
      run: thread.assistantTaskId !== undefined,
      keywords: [
        'thread',
        'threads',
        'assistant',
        kindLabel.toLocaleLowerCase(),
        ...(assistant ? [assistant.name.toLocaleLowerCase()] : [])
      ]
    })
  }

  return candidates
}
