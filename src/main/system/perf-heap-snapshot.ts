import { webContents } from 'electron'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { LOGS_DIRECTORY, isLogDayName, logDayName } from './log-paths'
import { Logger } from './logger'
import { perfTrace } from './perf-trace'
import type { StorageEngine } from '../storage/storage-engine'
import type { HeapSnapshotResult } from './perf-heap-snapshot-types'

/** The slice of storage this needs: an absolute path inside the app's root. */
type HeapSnapshotStorage = Pick<StorageEngine, 'resolve'>

/** How many snapshots one session may write. Each one is hundreds of megabytes. */
export const HEAP_SNAPSHOT_MAX_PER_SESSION = 3

/** How long to wait before another snapshot may be taken. */
export const HEAP_SNAPSHOT_COOLDOWN_MS = 10 * 60 * 1000

/** App total at or above this is worth a snapshot without being asked. */
export const HEAP_SNAPSHOT_AUTO_TOTAL_BYTES = 2_500 * 1024 * 1024

/** How many days of heap snapshots are kept under the log tree. */
export const HEAP_SNAPSHOT_RETENTION_DAYS = 7

/** Most snapshot files kept in one day folder; the oldest are removed first. */
export const HEAP_SNAPSHOT_MAX_FILES_PER_DAY = 8

/** Most bytes of snapshots kept in one day folder; the oldest are removed first. */
export const HEAP_SNAPSHOT_MAX_BYTES_PER_DAY = 2 * 1024 * 1024 * 1024

/** What one pruning pass removed. */
export interface HeapSnapshotPruneResult {
  removedDays: number
  removedFiles: number
  freedBytes: number
}

/**
 * Bound the heap snapshot tree on disk.
 *
 * Snapshots are hundreds of megabytes each, and a development or probe launch
 * that crosses the auto-snapshot threshold a few times per session can leave
 * gigabytes in one day folder. Old day folders lose their `heap/` directory and
 * a busy day keeps only its newest snapshots under both a file and byte cap.
 * Every removal is best-effort: pruning is housekeeping and must never disturb a
 * capture.
 */
export async function pruneOldHeapSnapshots(
  storage: HeapSnapshotStorage,
  now: Date = new Date()
): Promise<HeapSnapshotPruneResult> {
  const result: HeapSnapshotPruneResult = { removedDays: 0, removedFiles: 0, freedBytes: 0 }
  let days: string[]
  try {
    const entries = await readdir(storage.resolve(LOGS_DIRECTORY), { withFileTypes: true })
    days = entries
      .filter((entry) => entry.isDirectory() && isLogDayName(entry.name))
      .map((entry) => entry.name)
  } catch {
    return result
  }
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  cutoff.setDate(cutoff.getDate() - HEAP_SNAPSHOT_RETENTION_DAYS)
  const cutoffDay = logDayName(cutoff)
  for (const day of days) {
    const heapDirectory = storage.resolve(join(LOGS_DIRECTORY, day, 'heap'))
    if (day < cutoffDay) {
      try {
        const info = await stat(heapDirectory)
        if (!info.isDirectory()) continue
        await rm(heapDirectory, { recursive: true, force: true })
        result.removedDays += 1
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          Logger.dev('Old heap snapshot day could not be pruned:', error)
        }
      }
      continue
    }
    try {
      const entries = await readdir(heapDirectory, { withFileTypes: true })
      const files = (
        await Promise.all(
          entries
            .filter((entry) => entry.isFile() && entry.name.endsWith('.heapsnapshot'))
            .map(async (entry) => {
              const path = join(heapDirectory, entry.name)
              try {
                const info = await stat(path)
                return { path, size: info.size, mtimeMs: info.mtimeMs }
              } catch {
                return null
              }
            })
        )
      )
        .filter((file): file is { path: string; size: number; mtimeMs: number } => file !== null)
        .sort((left, right) => left.mtimeMs - right.mtimeMs)
      let remaining = files.length
      let totalBytes = files.reduce((sum, file) => sum + file.size, 0)
      while (
        files.length > 0 &&
        (remaining > HEAP_SNAPSHOT_MAX_FILES_PER_DAY ||
          (totalBytes > HEAP_SNAPSHOT_MAX_BYTES_PER_DAY && remaining > 1))
      ) {
        const oldest = files.shift()
        if (!oldest) break
        try {
          await rm(oldest.path, { force: true })
          remaining -= 1
          totalBytes -= oldest.size
          result.removedFiles += 1
          result.freedBytes += oldest.size
        } catch {
          break
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        Logger.dev('Heap snapshot day could not be pruned:', error)
      }
    }
  }
  return result
}

/** Whether the budget above allows one more capture right now. */
export function mayCaptureHeapSnapshot(input: {
  captures: number
  lastCaptureAt: number | null
  now: number
}): boolean {
  if (input.captures >= HEAP_SNAPSHOT_MAX_PER_SESSION) return false
  if (input.lastCaptureAt === null) return true
  return input.now - input.lastCaptureAt >= HEAP_SNAPSHOT_COOLDOWN_MS
}

export type { HeapSnapshotResult } from './perf-heap-snapshot-types'

/**
 * Full V8 heap snapshots of the app's renderer windows.
 *
 * A working set says how much a renderer costs; only a heap snapshot says what is
 * holding it. Chromium already knows how to write one, so the app asks its own
 * windows for a snapshot and leaves the file in the day folder's `heap/`
 * directory: open it in DevTools → Memory → Load, and the retainer chain names
 * the code that is holding the megabytes.
 *
 * Snapshots pause the renderer they are taken from, and the file is large, so
 * this is deliberately bounded: a handful per session, ten minutes apart, and
 * only tried automatically when the app has already grown past a threshold that
 * makes the cost worth paying.
 */
class PerfHeapSnapshots {
  private storage: HeapSnapshotStorage | null = null
  private captures = 0
  private lastCaptureAt: number | null = null
  private capturing = false

  /** Point the snapshot writer at the app's storage root. */
  initialize(storage: HeapSnapshotStorage): void {
    this.storage = storage
    void this.pruneOldSnapshots()
  }

  private async pruneOldSnapshots(): Promise<void> {
    if (!this.storage) return
    try {
      const pruned = await pruneOldHeapSnapshots(this.storage)
      if (pruned.removedDays > 0 || pruned.removedFiles > 0) {
        Logger.info('Old heap snapshots pruned', {
          removedDays: pruned.removedDays,
          removedFiles: pruned.removedFiles,
          freedBytes: pruned.freedBytes
        })
      }
    } catch (error) {
      Logger.dev('Heap snapshot pruning failed:', error)
    }
  }

  /** Whether one more capture is allowed right now. */
  get available(): boolean {
    return mayCaptureHeapSnapshot({
      captures: this.captures,
      lastCaptureAt: this.lastCaptureAt,
      now: Date.now()
    })
  }

  /**
   * Snapshot every app renderer window.
   *
   * Never throws: a snapshot is a diagnostic, and failing to take one must not
   * disturb the session it was meant to explain. A capture that is already in
   * flight is not started twice, because two snapshots at once would pause the
   * windows for twice as long to answer the same question.
   */
  async capture(reason: string): Promise<HeapSnapshotResult[]> {
    if (!this.storage || !this.available || this.capturing) return []
    this.capturing = true
    this.captures += 1
    this.lastCaptureAt = Date.now()
    const startedAt = Date.now()
    const written: HeapSnapshotResult[] = []
    void this.pruneOldSnapshots()
    try {
      const directory = join(LOGS_DIRECTORY, logDayName(), 'heap')
      for (const contents of this.rendererWindows()) {
        const surface = this.describe(contents)
        const stamp = new Date(startedAt).toISOString().replace(/[:.]/gu, '-')
        const fileName = `${stamp}-pid${this.pidOf(contents)}-${reason}.heapsnapshot`
        const relativePath = join(directory, sanitizeFileName(fileName))
        const absolutePath = this.storage.resolve(relativePath)
        try {
          await mkdir(this.storage.resolve(directory), { recursive: true })
          await contents.takeHeapSnapshot(absolutePath)
          const bytes = (await stat(absolutePath)).size
          written.push({ file: absolutePath, bytes, surface })
          Logger.info('Renderer heap snapshot written', { file: absolutePath, bytes, reason })
        } catch (error) {
          Logger.dev('Heap snapshot could not be written:', error)
        }
      }
    } finally {
      this.capturing = false
      perfTrace.record({
        id: `heap-snapshot-${startedAt}`,
        kind: 'mark',
        actor: 'main',
        name: 'main.heap.snapshot',
        startedAt,
        durationMs: Date.now() - startedAt,
        outcome: written.length > 0 ? 'ok' : 'error',
        context: {
          reason,
          surfaces: written.length,
          bytes: written.reduce((total, entry) => total + entry.bytes, 0),
          capturesThisSession: this.captures
        }
      })
    }
    return written
  }

  /**
   * The windows worth snapshotting: the app's own documents only.
   *
   * A heap snapshot pauses its renderer, and pausing an embedded browser tab or a
   * device mirror would freeze something the user is using for a diagnostic that
   * is about this app's own memory.
   */
  private rendererWindows(): Electron.WebContents[] {
    const targets: Electron.WebContents[] = []
    for (const contents of webContents.getAllWebContents()) {
      try {
        if (contents.isDestroyed() || contents.getType() !== 'window') continue
        targets.push(contents)
      } catch {
        // A window that died mid-enumeration is not a surface any more.
        continue
      }
    }
    return targets
  }

  private describe(contents: Electron.WebContents): string {
    try {
      return `${contents.getTitle() || 'window'} <${contents.getURL()}>`.slice(0, 200)
    } catch {
      return 'window'
    }
  }

  private pidOf(contents: Electron.WebContents): number {
    try {
      return contents.getOSProcessId()
    } catch {
      return 0
    }
  }
}

/** Keep the file name inside the log tree's safe character set. */
function sanitizeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/gu, '-')
}

/** The one snapshot writer the process uses. */
export const heapSnapshots = new PerfHeapSnapshots()
