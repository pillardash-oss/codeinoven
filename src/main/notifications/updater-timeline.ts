/**
 * The update timeline: when the app last looked for a release, and when it last
 * started running a different version than the one before.
 *
 * It lives in storage rather than in `UpdaterStatus` alone because both answers
 * outlive the process they describe. An update ends with the app quitting and
 * the new build launching, so "when did we last update" can only be observed by
 * the *next* launch comparing the version it runs with the one the previous
 * launch recorded. The check stamp is the same: a fresh launch that has not
 * checked yet still knows when the last check happened.
 *
 * The module is deliberately pure. `UpdaterService` owns the file and the
 * status broadcast; nothing here touches the filesystem or Electron.
 */

/** Relative storage path of the persisted timeline. */
export const UPDATE_TIMELINE_FILE = 'updater/timeline.json'

export interface UpdaterTimeline {
  /** The version the previous launch ran, used to detect that an update applied. */
  version: string | null
  /** Epoch ms of the last update check attempt. */
  checkedAt: number | null
  /** Epoch ms of the launch that first ran the version now installed. */
  updatedAt: number | null
  /** The version the running one replaced; null on a first install. */
  updatedFromVersion: string | null
}

/** A timeline that has never recorded anything. */
export function emptyUpdaterTimeline(): UpdaterTimeline {
  return { version: null, checkedAt: null, updatedAt: null, updatedFromVersion: null }
}

function stamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function version(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** Read a stored file defensively: a hand-edited or half-written file is empty. */
export function parseUpdaterTimeline(raw: unknown): UpdaterTimeline {
  if (!raw || typeof raw !== 'object') return emptyUpdaterTimeline()
  const record = raw as Record<string, unknown>
  return {
    version: version(record.version),
    checkedAt: stamp(record.checkedAt),
    updatedAt: stamp(record.updatedAt),
    updatedFromVersion: version(record.updatedFromVersion)
  }
}

/** True when two timelines hold the same values, so a save can be skipped. */
export function sameUpdaterTimeline(a: UpdaterTimeline, b: UpdaterTimeline): boolean {
  return (
    a.version === b.version &&
    a.checkedAt === b.checkedAt &&
    a.updatedAt === b.updatedAt &&
    a.updatedFromVersion === b.updatedFromVersion
  )
}

/**
 * Fold the version now running into the stored timeline.
 *
 * A changed version means an update was applied — through the updater, a manual
 * install, or a channel switch — and this launch is the first to run it, so the
 * moment is stamped. A first ever launch (no stored version) and an unchanged
 * version record nothing about updates; they only remember which version to
 * compare against next time.
 */
export function reconcileUpdaterTimeline(
  stored: UpdaterTimeline,
  currentVersion: string,
  now: number
): UpdaterTimeline {
  const running = currentVersion.trim()
  if (stored.version === running) return stored
  if (stored.version === null || running === '') return { ...stored, version: running || null }
  return { ...stored, version: running, updatedAt: now, updatedFromVersion: stored.version }
}

/** Record that a check just ran, against the version it ran on. */
export function recordUpdateCheck(
  timeline: UpdaterTimeline,
  currentVersion: string,
  checkedAt: number
): UpdaterTimeline {
  const running = currentVersion.trim()
  return {
    ...timeline,
    version: running === '' ? timeline.version : running,
    checkedAt
  }
}
