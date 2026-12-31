/**
 * Wording and counting rules for the working-trace header's worker badge.
 *
 * The badge answers how many pawns and nested sub-agents this turn spawned,
 * keeping the two worker kinds distinct in both the visible label and the
 * tooltip. Keeping the wording here means the tooltip and the visible label
 * can never disagree about the same turn.
 */

import { subagentIsRunning } from '$lib/subagent-presentation'
import type { SubagentPart } from '$lib/working-trace-parts'

export interface WorkerGroupCounts {
  total: number
  running: number
  pawns: number
  runningPawns: number
  subagents: number
  runningSubagents: number
}

export function workerGroupCounts(parts: readonly SubagentPart[]): WorkerGroupCounts {
  let running = 0
  let pawns = 0
  let runningPawns = 0
  let subagents = 0
  let runningSubagents = 0
  for (const part of parts) {
    const isRunning = subagentIsRunning(part.activity)
    if (isRunning) running += 1
    if (part.activity.pawn === true) {
      pawns += 1
      if (isRunning) runningPawns += 1
    } else {
      subagents += 1
      if (isRunning) runningSubagents += 1
    }
  }
  return { total: parts.length, running, pawns, runningPawns, subagents, runningSubagents }
}

/** Visible worker-kind copy: "1 pawn", "2 sub-agents", or both kinds together. */
export function workerGroupLabel(counts: WorkerGroupCounts): string {
  const pieces: string[] = []
  if (counts.pawns > 0) pieces.push(`${counts.pawns} ${counts.pawns === 1 ? 'pawn' : 'pawns'}`)
  if (counts.subagents > 0)
    pieces.push(`${counts.subagents} ${counts.subagents === 1 ? 'sub-agent' : 'sub-agents'}`)
  return pieces.join(' · ') || '0 workers'
}

/** Tooltip naming both worker kinds and how many are live. */
export function workerGroupTitle(counts: WorkerGroupCounts): string {
  return `${workerGroupLabel(counts)} - ${counts.running} running - open list`
}

/** Heading for the worker dropdown or touch sheet. */
export function workerListTitle(counts: WorkerGroupCounts): string {
  if (counts.pawns > 0 && counts.subagents === 0) return counts.pawns === 1 ? 'Pawn' : 'Pawns'
  if (counts.subagents > 0 && counts.pawns === 0)
    return counts.subagents === 1 ? 'Sub-agent' : 'Sub-agents'
  return 'Pawns and sub-agents'
}

/** Tooltip for the trace header badge. */
export function subagentBadgeTitle(counts: WorkerGroupCounts): string {
  return workerGroupTitle(counts)
}

/** Visible trace header badge copy. */
export function subagentBadgeLabel(counts: WorkerGroupCounts): string {
  return workerGroupLabel(counts)
}
