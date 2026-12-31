/**
 * Background checkpoint maintenance timers.
 *
 * Keeps legacy checkpoint conversion and bounded historical map trimming
 * moving while the app stays open.
 */

import {
  backfillChangeProvenanceOnLaunch,
  convertCheckpointDataToJsonb,
  trimHistoricalCheckpointMapsOnLaunch
} from '../../storage/checkpoint/checkpoint-startup-maintenance'
import { Logger } from '../../system/logger'
import type { Database } from '../../database/database'

/** How often an open session re-checks the checkpoint table it keeps growing. */
const CHECKPOINT_TRIM_INTERVAL_MS = 30 * 60 * 1000

/**
 * Re-run the bounded checkpoint trim while the app stays open.
 *
 * The launch pass cannot trim a turn that finished minutes ago (a checkpoint
 * keeps its whole-project maps through the retry window), so a long session that
 * never restarts would hold every map it ever wrote. This timer repeats the same
 * bounded pass, which reads and writes only the database worker's connection.
 * Unreferenced, so it never keeps the process alive, and re-armed from `finally`
 * so one failure does not end the schedule.
 */
const CHECKPOINT_JSONB_RETRY_MS = 2_000

/** Keep converting legacy checkpoint rows in short background slices until none remain. */
export function scheduleCheckpointJsonbConversion(database: Database): void {
  void convertCheckpointDataToJsonb(database)
    .then((converted) => {
      if (converted === 0) return
      const timer = setTimeout(
        () => scheduleCheckpointJsonbConversion(database),
        CHECKPOINT_JSONB_RETRY_MS
      )
      timer.unref?.()
    })
    .catch((error: unknown) => {
      Logger.dev('Checkpoint JSONB conversion failed (non-fatal):', error)
    })
}

export function scheduleCheckpointTrim(database: Database): void {
  const timer = setTimeout(() => {
    void trimHistoricalCheckpointMapsOnLaunch(database)
      .catch((error: unknown) => {
        Logger.dev('Checkpoint trim failed (non-fatal):', error)
        return 0
      })
      .then(() =>
        // The same tick reads the provenance of the turns that finished since the
        // last one: their tool calls are mirrored after the checkpoint settles,
        // which is why their cards read `Detected` on every file.
        backfillChangeProvenanceOnLaunch(database).catch((error: unknown) => {
          Logger.dev('Change provenance backfill failed (non-fatal):', error)
          return 0
        })
      )
      .finally(() => scheduleCheckpointTrim(database))
  }, CHECKPOINT_TRIM_INTERVAL_MS)
  timer.unref?.()
}
