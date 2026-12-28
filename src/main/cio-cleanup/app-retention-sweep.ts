import type { Dirent } from 'node:fs'
import { lstat, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import type { CioCleanupRemovalRecord } from '../../lib/types/cio-cleanup'
import { isLogDayName } from '../system/log-paths'
import { measurePaths } from '../storage-manager/storage-measure'
import { chromiumCachePaths, chromiumProfileRoots } from '../storage-manager/storage-areas'
import {
  PI_EXTENSIONS_DIRECTORY,
  piExtensionVersionSegment
} from '../drivers/pi/pi-extension-paths'

const DAY_MS = 24 * 60 * 60_000

export interface AppRetentionSweepOptions {
  configRoot: string
  currentVersion: string
  retentionDays: number
  now?: number
  /** Packaged launches may drop the whole dev profile; dev launches keep their own. */
  isPackaged?: boolean
  /** Threads and sessions that still exist, so orphan driver records are safe to drop. */
  liveThreadIds?: ReadonlySet<string>
  liveSessionIds?: ReadonlySet<string>
}

export interface AppRetentionSweepResult {
  removed: CioCleanupRemovalRecord[]
  entriesRemoved: number
  bytesRemoved: number
}

interface SweepContext {
  root: string
  cutoff: number
  records: CioCleanupRemovalRecord[]
  entries: number
  bytes: number
}

/** Sweep every app-owned folder whose contents are disposable by age or by nature. */
export async function sweepAppRetention(
  options: AppRetentionSweepOptions
): Promise<AppRetentionSweepResult> {
  const root = resolve(options.configRoot)
  const now = options.now ?? Date.now()
  const cutoff = now - options.retentionDays * DAY_MS
  const context: SweepContext = { root, cutoff, records: [], entries: 0, bytes: 0 }
  await sweepLogs(context)
  await sweepEphCwd(context)
  await sweepCaches(context, options.isPackaged !== false)
  await sweepRuntime(context, options.currentVersion)
  await sweepDriverSessions(context, options.liveThreadIds, options.liveSessionIds)
  return {
    removed: context.records.slice(-200),
    entriesRemoved: context.entries,
    bytesRemoved: context.bytes
  }
}

async function removeEntry(
  context: SweepContext,
  absolutePath: string,
  target: string,
  recursive: boolean
): Promise<void> {
  const info = await lstat(absolutePath).catch(() => null)
  if (!info) return
  const measured = await measurePaths([absolutePath]).catch(() => ({ bytes: 0, files: 1 }))
  try {
    await rm(absolutePath, { recursive, force: true, maxRetries: 2 })
  } catch {
    return
  }
  context.entries += Math.max(1, measured.files)
  context.bytes += measured.bytes
  context.records.push({
    target,
    path: relative(context.root, absolutePath).split(sep).join('/'),
    kind: info.isDirectory() && !info.isSymbolicLink() ? 'directory' : 'file',
    entries: Math.max(1, measured.files),
    bytes: measured.bytes
  })
}

async function sweepLogs(context: SweepContext): Promise<void> {
  const logsRoot = join(context.root, 'logs')
  const cutoffDate = new Date(context.cutoff)
  cutoffDate.setHours(0, 0, 0, 0)
  const cutoffDay = cutoffDate.getTime()
  let entries: Dirent[]
  try {
    entries = await readdir(logsRoot, { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    const absolute = join(logsRoot, entry.name)
    if (entry.isDirectory() && !entry.isSymbolicLink() && isLogDayName(entry.name)) {
      const [year, month, day] = entry.name.split('-').map(Number)
      const dayStart = new Date(year ?? 0, (month ?? 1) - 1, day ?? 1).getTime()
      if (dayStart < cutoffDay) await removeEntry(context, absolute, 'Logs', true)
      continue
    }
    try {
      const info = await lstat(absolute)
      if (!info.isDirectory() && info.mtimeMs < context.cutoff) {
        await removeEntry(context, absolute, 'Logs', false)
      }
    } catch {
      // Vanished under us.
    }
  }
  await sweepOldFiles(context, join(context.root, 'local-ai', 'logs'), 'Logs')
}

async function sweepEphCwd(context: SweepContext): Promise<void> {
  const ephRoot = join(context.root, 'eph-cwd')
  let entries: Dirent[]
  try {
    entries = await readdir(ephRoot, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const absolute = join(ephRoot, entry.name)
    try {
      const info = await lstat(absolute)
      if (info.mtimeMs < context.cutoff) {
        await removeEntry(context, absolute, 'Ephemeral working directories', true)
      }
    } catch {
      // Vanished under us.
    }
  }
}

async function sweepOldFiles(
  context: SweepContext,
  directory: string,
  target: string
): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const absolute = join(directory, entry.name)
    try {
      const info = await lstat(absolute)
      if (info.mtimeMs < context.cutoff) {
        await removeEntry(context, absolute, target, info.isDirectory() && !info.isSymbolicLink())
      }
    } catch {
      // Vanished under us.
    }
  }
}

async function sweepCaches(context: SweepContext, isPackaged: boolean): Promise<void> {
  const devProfile = join(context.root, 'dev-browser-profile')
  if (isPackaged) {
    await removeEntry(context, devProfile, 'Dev browser profile', true)
  }
  for (const profileRoot of await chromiumProfileRoots(context.root)) {
    if (isPackaged && resolve(profileRoot) === resolve(devProfile)) continue
    for (const cachePath of await chromiumCachePaths(profileRoot)) {
      await removeEntry(context, cachePath, 'Browser caches', true)
    }
  }
}

async function sweepRuntime(context: SweepContext, currentVersion: string): Promise<void> {
  const currentSegment = piExtensionVersionSegment(currentVersion)
  const extensionsRoot = join(context.root, PI_EXTENSIONS_DIRECTORY)
  let extensionEntries: Dirent[]
  try {
    extensionEntries = await readdir(extensionsRoot, { withFileTypes: true })
  } catch {
    extensionEntries = []
  }
  for (const entry of extensionEntries) {
    if (entry.name === currentSegment) continue
    await removeEntry(context, join(extensionsRoot, entry.name), 'Old Pi extensions', true)
  }
  // Legacy per-session extension copies: the shared module replaced them.
  const coreRoot = join(context.root, 'runtime', 'cio-core-tools')
  let coreEntries: Dirent[]
  try {
    coreEntries = await readdir(coreRoot, { withFileTypes: true })
  } catch {
    coreEntries = []
  }
  for (const entry of coreEntries) {
    const absolute = join(coreRoot, entry.name)
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const before = await lstat(absolute).catch(() => null)
    await removeEntry(context, join(absolute, 'cio-core-tools.ts'), 'Old Pi extensions', false)
    if (before && before.mtimeMs < context.cutoff) {
      await removeEntry(context, absolute, 'Pi session runtime files', true)
    }
  }
  const providersRoot = join(context.root, 'runtime', 'cio-providers')
  let providerEntries: Dirent[]
  try {
    providerEntries = await readdir(providersRoot, { withFileTypes: true })
  } catch {
    providerEntries = []
  }
  for (const entry of providerEntries) {
    await removeEntry(context, join(providersRoot, entry.name), 'Old Pi extensions', true)
  }
  await sweepOldFiles(context, join(context.root, 'runtime', 'agent-processes'), 'Process logs')
}

async function sweepDriverSessions(
  context: SweepContext,
  liveThreadIds?: ReadonlySet<string>,
  liveSessionIds?: ReadonlySet<string>
): Promise<void> {
  // Without the live sets every record would look orphaned; skip rather than guess.
  if (!liveThreadIds || !liveSessionIds) return
  const driversRoot = join(context.root, 'drivers')
  let drivers: Dirent[]
  try {
    drivers = await readdir(driversRoot, { withFileTypes: true })
  } catch {
    return
  }
  for (const driver of drivers) {
    if (!driver.isDirectory() || driver.isSymbolicLink()) continue
    const sessionsRoot = join(driversRoot, driver.name, 'sessions')
    let files: string[]
    try {
      files = await readdir(sessionsRoot)
    } catch {
      continue
    }
    for (const name of files) {
      if (!name.endsWith('.json')) continue
      const sessionId = name.slice(0, -'.json'.length)
      if (liveSessionIds.has(sessionId)) continue
      const absolute = join(sessionsRoot, name)
      try {
        const info = await stat(absolute)
        if (info.mtimeMs >= context.cutoff) continue
        const raw = await readFile(absolute, 'utf8')
        const parsed = JSON.parse(raw) as { threadId?: unknown }
        const threadId = typeof parsed.threadId === 'string' ? parsed.threadId : undefined
        if (threadId && liveThreadIds.has(threadId)) continue
        await removeEntry(context, absolute, 'Orphaned driver sessions', false)
      } catch {
        // Unreadable or vanished; keep it.
      }
    }
  }
}
