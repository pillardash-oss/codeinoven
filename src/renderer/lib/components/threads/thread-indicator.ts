import { isOrchestrationChildThread, type Thread } from '$shared/types'

/**
 * The single indicator slot a thread row can show. Speech, browser sound and
 * computer use compete for it, and exactly one of them wins.
 *
 * `transcribing-send` and `transcribing-steer` are the armed refinements of a
 * transcription in flight: the user has told the app how the transcript should
 * be delivered once it lands, so the row shows that intent rather than plain
 * processing.
 *
 * `browser-audio` is a browser tab of this thread playing sound. It is not a
 * speech action of the app's own, but it is still sound the user can hear coming
 * from a thread, so it takes the same slot and competes the same way: the mark
 * must say which thread is making the noise the user is hearing.
 *
 * `engineering` is the durable Engineering mark: the thread has engaged the
 * Engineering lifecycle, or the independent audit that is the other half of the
 * same tooling (see {@link threadUsesEngineeringTooling}). It is not an action in
 * flight, so it carries the oldest candidate time and yields the slot to any live
 * action (recording, speaking, transcription, computer use, browser sound)   the
 * transient action is the more urgent fact, and the Engineering mark returns
 * the moment the slot is free.
 *
 * `display` is an agent mirroring the device it is working on (an emulator, a
 * simulator, a phone on a cable), reported by the `ext_simulation` call that asked
 * the panel to show it. It competes on the same "last action wins" rule.
 *
 * `orchestrator` is the durable workstation mark: this thread started work in
 * another project with `cio_orchestrate_dispatch`. It is a fact about the thread
 * that asked, not about the run, so it appears on every thread kind   a project
 * thread, a chat, an assistant task   and yields the slot to live actions for the
 * same reason the Engineering mark does.
 *
 * `background` is the durable "still working somewhere" mark: this thread's turn
 * has ended, but its harness is still running a command it backgrounded and will
 * wake the thread when that command finishes. It wears the terminal glyph because
 * the work is a shell command the reader cannot see in the conversation anymore,
 * and like the other durable marks it yields the slot to any live action   a
 * thread that wakes while a command is still running shows the running turn.
 *
 * `pawn` is the durable delegation mark: this thread spawned a pawn agent   a
 * worker thread of its own that answers only to it (`cio_pawn_agent`). A pawn is
 * hidden from the thread list and lives on its own thread, so the mark is the one
 * place the spawner's row says the work it started belongs to it (the pawn board
 * lists those threads). Like the other durable marks it is a fact about the
 * thread, not an action in flight, so it never takes the slot from a live one.
 */
export type ThreadIndicator =
  | 'background'
  | 'display'
  | 'recording'
  | 'speaking'
  | 'transcribing'
  | 'transcribing-send'
  | 'transcribing-steer'
  | 'computer-use'
  | 'browser-audio'
  | 'browser-microphone'
  | 'browser-camera'
  | 'browser-screen'
  | 'engineering'
  | 'orchestrator'
  | 'pawn'

export interface ThreadIndicatorCandidate {
  indicator: ThreadIndicator
  /** Wall-clock time the action this candidate represents began. */
  at: number
}

/**
 * Pick the row's indicator under the app's "last action wins" rule: the
 * candidate whose action began most recently takes the slot.
 *
 * Order carries meaning. Candidates are supplied from the most to the least
 * preferred, and an identical `at` keeps the earlier candidate, which preserves
 * the speech precedence that already governs the slot (listening, then
 * speaking, then transcribing) when two actions share a timestamp.
 */
export function resolveThreadIndicator(
  candidates: readonly ThreadIndicatorCandidate[]
): ThreadIndicator | null {
  let winner: ThreadIndicatorCandidate | null = null
  for (const candidate of candidates) {
    if (winner === null || candidate.at > winner.at) winner = candidate
  }
  return winner?.indicator ?? null
}

/**
 * Whether a thread has engaged Engineering tooling at all, which is what the
 * row's Engineering mark reports.
 *
 * The durable `engineering` marker covers the Engineering lifecycle. The
 * independent (spec-less) audit is the other half of the same tooling and is
 * deliberately locked out of the lifecycle modes, so it never sets that marker:
 * it carries its own durable pair instead (`independentAudit` while the switch
 * is on, `independentAuditInitialized` once the first run starts). A thread
 * whose audit report is waiting must wear the same mark the lifecycle threads
 * wear, or the one moment it is asking for the user is the moment it reads as an
 * ordinary conversation.
 */
export function threadUsesEngineeringTooling(
  thread: Pick<Thread, 'engineering' | 'independentAudit' | 'independentAuditInitialized'>
): boolean {
  return (
    thread.engineering === true ||
    thread.independentAudit === true ||
    thread.independentAuditInitialized === true
  )
}

/**
 * Whether the conversation view must load this thread's Engineering state
 * (lifecycle, Spec, Brainstorm, PRD, Assignment, audit).
 *
 * Engineering state exists only where the tooling was engaged, plus the
 * orchestration children that carry a coordinator's work and never set the
 * marker themselves. The old rule was "not a chat thread", which made every
 * ordinary conversation ask six thread-scoped engines on mount and on every turn
 * boundary for state that cannot exist there: IPC on the conversation's critical
 * path, and a background read racing a deleted thread. Chat threads (Chats, the
 * Assistant space, browser assistant chats) own no Engineering state at all.
 *
 * The audit fields are here on purpose. The independent (spec-less) audit never
 * sets the Engineering marker, so its own durable pair is what keeps it
 * hydrated, and a row that still carries an audit gate or a durable auditor
 * thread is never treated as an ordinary conversation even if a marker is
 * missing from an older database.
 */
export function threadHydratesEngineeringState(
  thread: Pick<
    Thread,
    | 'engineering'
    | 'independentAudit'
    | 'independentAuditInitialized'
    | 'coordinatorThreadId'
    | 'assignmentId'
    | 'assignmentRole'
    | 'achievementRole'
    | 'auditState'
    | 'auditorThreadId'
  >
): boolean {
  return (
    threadUsesEngineeringTooling(thread) ||
    isOrchestrationChildThread(thread) ||
    thread.auditState !== undefined ||
    thread.auditorThreadId !== undefined
  )
}

/**
 * The durable marks, in the order a row draws them.
 *
 * Every one of these is a fact about the thread that outlives a single run: the
 * tooling it engaged, the work it dispatched elsewhere, the workers it spawned,
 * and the command its harness is still running after the turn ended. They are
 * collected here so the row's own derivation stays a list of candidates rather
 * than a growing block of conditions.
 */
export function durableThreadIndicators(facts: {
  /** The Engineering lifecycle, or the audit that shares its tooling. */
  engineering: boolean
  /** Work this thread dispatched into another project. */
  dispatched: boolean
  /** Pawn agents this thread spawned, which live on threads of their own. */
  delegates: boolean
  /** Commands the harness backgrounded and has not finished. */
  backgroundCommands: number
}): ThreadIndicator[] {
  const marks: ThreadIndicator[] = []
  if (facts.engineering) marks.push('engineering')
  if (facts.dispatched) marks.push('orchestrator')
  if (facts.delegates) marks.push('pawn')
  if (facts.backgroundCommands > 0) marks.push('background')
  return marks
}
