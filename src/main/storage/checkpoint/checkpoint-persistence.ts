import type { Database } from '../../database/database'
import type { WorkerLane } from '../../database/database-worker'
import { runLocalAll } from '../../database/database/database-sql-fallbacks'
import type { CheckpointFile, ProjectCheckpoint } from '../../git/change-tracking-service'
import type { TurnCheckpoint } from '../checkpoint-manager'

/**
 * Bounded read on the maintenance worker's connection so disk I/O and SQLite
 * iteration never block the Electron main process. A byte-truncated result is
 * returned as-is   re-running the query unbounded on the primary connection
 * would move exactly the oversized payload this boundary exists to avoid back
 * onto the main thread. The primary connection is only consulted when no
 * worker exists (in-memory test databases and a stopped worker). A worker
 * that ran the query and failed must not be retried on main: checkpoint rows
 * carry multi-megabyte snapshot JSON, and `json_extract` over one of them
 * allocates megabytes while parsing it for SQLite's JSONB format.
 */
export async function queryCheckpointRows<Row = Record<string, unknown>>(
  db: Database,
  sql: string,
  params: unknown[],
  maxRows: number,
  options: { lane?: WorkerLane } = {}
): Promise<Row[]> {
  const result = await db.queryViaWorker(sql, params, maxRows, {
    allowPrimaryFallback: false,
    ...(options.lane ? { lane: options.lane } : {})
  })
  if (!result.ok) {
    const hasWorker = db.hasMaintenanceWorker() || db.hasReadLane()
    if (hasWorker) throw new Error(result.error ?? 'checkpoint read failed')
    return runLocalAll(db, sql, params) as Row[]
  }
  return (result.rows ?? []) as Row[]
}

/** Single write statement on the maintenance worker's connection (primary fallback). */
export async function writeCheckpointRow(
  db: Database,
  sql: string,
  params: unknown[]
): Promise<void> {
  const result = await db.executeViaWorker(sql, params)
  if (!result.ok) {
    throw new Error(result.error ?? 'checkpoint write failed')
  }
}

/**
 * Prune the project-wide `before`/`after` file maps down to the changed
 * paths. The full maps duplicate the per-change snapshots and dominate the
 * row size (each entry is a tracked repo file), so a finished checkpoint only
 * retains what rollback, summaries, diffs, and blob pruning actually need.
 * Unfiltered empty checkpoints keep their maps for legacy recovery. A
 * filtered empty checkpoint normally drops them, because retaining two full
 * project maps on every read-only turn would waste storage, but a turn whose
 * whole project-wide diff was filtered away passes `keepProjectMaps`: that is
 * the one state where the maps are the only evidence of what went missing.
 */
export function compactCheckpoint(
  checkpoint: TurnCheckpoint,
  keepProjectMaps = false
): TurnCheckpoint {
  if (keepProjectMaps) return checkpoint
  if (checkpoint.changes.length === 0 && checkpoint.changeFilterApplied !== true) {
    return checkpoint
  }
  const paths = new Set(checkpoint.changes.map((change) => change.path))
  const trimFiles = (snapshot: ProjectCheckpoint): ProjectCheckpoint => {
    const files: Record<string, CheckpointFile> = {}
    for (const path of paths) {
      const file = snapshot.files[path]
      if (file) files[path] = file
    }
    return { ...snapshot, files }
  }
  // A change rescued from this turn's own write evidence (a path the
  // project-wide snapshot never listed, such as a file inside an excluded
  // directory) carries a file entry the snapshot maps do not. Blob pruning
  // and rollback both read the maps, so every change-referenced entry has to
  // be written back into them or the content is collected while the change
  // still claims it.
  const withChangeFiles = (
    snapshot: ProjectCheckpoint,
    side: 'before' | 'after'
  ): ProjectCheckpoint => {
    const files = { ...snapshot.files }
    let added = false
    for (const change of checkpoint.changes) {
      const file = change[side]
      if (!file || files[change.path]) continue
      files[change.path] = file
      added = true
    }
    return added ? { ...snapshot, files } : snapshot
  }
  return {
    ...checkpoint,
    before: withChangeFiles(trimFiles(checkpoint.before), 'before'),
    ...(checkpoint.after ? { after: withChangeFiles(trimFiles(checkpoint.after), 'after') } : {})
  }
}
