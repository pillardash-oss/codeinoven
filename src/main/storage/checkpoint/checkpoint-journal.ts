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
}): Promise<TurnCheckpoint> {
  const { checkpoint, after, entries, status, failure, stopReason, tracker } = input
  if (!after) throw new Error('Journal completion requires an after snapshot')
  const changes = aggregateTurnJournalEntries(entries).map((entry) => ({
    path: entry.path,
    kind: entry.kind,
    ...(entry.before ? { before: entry.before } : {}),
    ...(entry.after ? { after: entry.after } : {})
  }))
  const beforeFiles: Record<string, CheckpointFile> = { ...checkpoint.before.files }
  const afterFiles: Record<string, CheckpointFile> = { ...after.files }
  const toolSources: Record<string, NonNullable<TurnCheckpoint['toolSources']>[string]> = {}
  const changeSourceRefs: NonNullable<TurnCheckpoint['changeSourceRefs']> = {}
  for (const aggregated of aggregateTurnJournalEntries(entries)) {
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
  const beforeStates = new Map<string, CheckpointFile | null>()
  for (const path of paths) {
    if (report.before?.has(path)) beforeStates.set(path, report.before.get(path) ?? null)
    else beforeStates.set(path, active?.journalDriven ? (active.before.files[path] ?? null) : null)
  }
  const afterStates = await captureToolPathStates(tracker, report.projectPath, paths)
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
