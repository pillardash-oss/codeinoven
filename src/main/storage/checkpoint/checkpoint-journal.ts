import { toPosixPath } from '../../../lib/paths'
import type { CheckpointFile, ChangeTrackingService } from '../../git/change-tracking-service'
import type { TurnCheckpointStatus, TurnCheckpointStopReason } from '../../../lib/types'
import type { TurnCheckpoint } from '../checkpoint-manager'
import { boundCheckpointFailure } from './checkpoint-errors'
import { calculateLineStats } from './checkpoint-diff'
import { snapshotChangeBreakdown } from './checkpoint-breakdown'
import {
  aggregateTurnJournalEntries,
  appendTurnJournalEntries,
  buildToolJournalEntries,
  readTurnJournalEntries,
  type TurnJournalEntry
} from './turn-journal'

/**
 * Build the settled checkpoint from the thread's turn journal.
 *
 * The journal already holds one content-verified entry per successful tool
 * call, so the changes list is exactly the net set of files those calls wrote.
 * The two project snapshots are still kept (trimmed to these paths) because
 * rollback and redo need their immutable content hashes.
 */
export async function applyJournalTurnCompletion(input: {
  checkpoint: TurnCheckpoint
  after: TurnCheckpoint['after']
  entries: readonly TurnJournalEntry[]
  status: Extract<TurnCheckpointStatus, 'completed' | 'failed' | 'interrupted'>
  failure?: string
  stopReason?: TurnCheckpointStopReason
  tracker: ChangeTrackingService
  foreign?: {
    claimed: ReadonlyMap<string, number>
    window: ReadonlyMap<string, number>
  }
}): Promise<TurnCheckpoint> {
  const { checkpoint, after, entries, status, failure, stopReason, tracker, foreign } = input
  if (!after) throw new Error('Journal completion requires an after snapshot')
  // A shell window only proves a file moved while the command ran, never which
  // process wrote it. Another thread editing the same shared working tree at
  // that moment is indistinguishable from the command's own hidden write, so a
  // window entry is dropped when another thread claimed or observed that path.
  // Precise per-tool entries are already content-verified against their own
  // target and stay authoritative.
  const keptEntries = entries.filter((entry) => {
    if (entry.source.verification !== 'shell-window-and-content') return true
    return !(foreign?.claimed.has(entry.path) || foreign?.window.has(entry.path))
  })
  const changes = aggregateTurnJournalEntries(keptEntries).map((entry) => ({
    path: entry.path,
    kind: entry.kind,
    ...(entry.before ? { before: entry.before } : {}),
    ...(entry.after ? { after: entry.after } : {})
  }))
  const beforeFiles: Record<string, CheckpointFile> = { ...checkpoint.before.files }
  const afterFiles: Record<string, CheckpointFile> = { ...after.files }
  const toolSources: Record<string, NonNullable<TurnCheckpoint['toolSources']>[string]> = {}
  const changeSourceRefs: NonNullable<TurnCheckpoint['changeSourceRefs']> = {}
  for (const aggregated of aggregateTurnJournalEntries(keptEntries)) {
    if (aggregated.before) beforeFiles[aggregated.path] = aggregated.before
    else delete beforeFiles[aggregated.path]
    if (aggregated.after) afterFiles[aggregated.path] = aggregated.after
    else delete afterFiles[aggregated.path]
    changeSourceRefs[aggregated.path] = aggregated.sources.map((source) => ({
      toolPartId: source.toolPartId,
      verification: source.verification,
      ...(source.window ? { window: source.window } : {})
    }))
    for (const source of aggregated.sources) toolSources[source.toolPartId] = source
  }
  const lineStats = await calculateLineStats(tracker, changes)
  const completionFailure = failure ? boundCheckpointFailure(failure) : ''
  return {
    ...checkpoint,
    status,
    before: { ...checkpoint.before, files: beforeFiles },
    after: { ...after, files: afterFiles },
    changes,
    journalDriven: true,
    changeFilterApplied: true,
    toolSources,
    changeSourceRefs,
    lineStats: lineStats.stats,
    breakdown: await snapshotChangeBreakdown(
      changes.map((change) => ({
        path: change.path,
        additions: lineStats.stats[change.path]?.additions,
        deletions: lineStats.stats[change.path]?.deletions
      }))
    ),
    completedAt: Date.now(),
    ...(stopReason ? { stopReason } : {}),
    ...(completionFailure ? { failure: completionFailure } : {})
  }
}

/** Capture current content-backed states of candidate tool-call paths. */
export async function captureToolPathStates(
  tracker: ChangeTrackingService,
  projectPath: string,
  paths: readonly string[]
): Promise<Map<string, CheckpointFile | null>> {
  const unique = [...new Set(paths.map((path) => toPosixPath(path)))]
  const states = new Map<string, CheckpointFile | null>()
  for (let index = 0; index < unique.length; index += 16) {
    const batch = unique.slice(index, index + 16)
    const captured = await Promise.all(
      batch.map((path) => tracker.capturePath(projectPath, path).catch(() => null))
    )
    for (let offset = 0; offset < batch.length; offset += 1) {
      const path = batch[offset]
      if (path) states.set(path, captured[offset] ?? null)
    }
  }
  return states
}

/** Record one completed tool call's real file changes into the thread journal. */
export async function recordToolCallJournalChange(input: {
  tracker: ChangeTrackingService
  active: TurnCheckpoint | null
  report: {
    projectId: string
    threadId: string
    turnId: string
    projectPath: string
    toolPartId: string
    paths: readonly string[]
    before?: ReadonlyMap<string, CheckpointFile | null>
    source: import('../../../lib/types').FileChangeSource
  }
}): Promise<string[]> {
  const { tracker, active, report } = input
  const paths = [...new Set(report.paths.map((path) => toPosixPath(path)))]
  if (paths.length === 0) return []
  const existingEntries = await readTurnJournalEntries(
    report.projectId,
    report.threadId,
    report.turnId
  )
  const lastAfterByPath = new Map<string, CheckpointFile>()
  for (const entry of existingEntries) {
    if (entry.after) lastAfterByPath.set(entry.path, entry.after)
  }
  const afterStates = await captureToolPathStates(tracker, report.projectPath, paths)
  const beforeStates = new Map<string, CheckpointFile | null>()
  for (const path of paths) {
    const captured = report.before?.has(path) ? (report.before.get(path) ?? null) : undefined
    const after = afterStates.get(path) ?? null
    const knownBefore =
      lastAfterByPath.get(path) ??
      (active?.journalDriven ? (active.before.files[path] ?? null) : null)
    const capturedHash = captured?.hash ?? null
    const afterHash = after?.hash ?? null
    const knownHash = knownBefore?.hash ?? null
    // A harness may emit a tool's running and completed events only after the
    // write has landed, so a "before" read can see the new bytes. When that
    // happens, the turn's known prior state (last journal entry or baseline)
    // is the real before-state for this call.
    const before =
      captured !== undefined && (capturedHash !== afterHash || knownHash === afterHash)
        ? captured
        : knownBefore
    beforeStates.set(path, before)
  }
  const entries = buildToolJournalEntries(paths, beforeStates, afterStates, {
    turnId: report.turnId,
    toolPartId: report.toolPartId,
    source: report.source,
    createdAt: Date.now()
  })
  if (entries.length > 0) {
    await appendTurnJournalEntries(report.projectId, report.threadId, report.turnId, entries)
  }
  return entries.map((entry) => entry.path)
}
