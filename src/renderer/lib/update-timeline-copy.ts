import { formatCompactAge, formatDate, formatDateTime } from '$shared/date-time-format'

/**
 * When the app last checked for an update, and when it last started running a
 * new version.
 *
 * Both are stored as instants, so both need the same two readings: the relative
 * one while it is recent ("10m ago"), and the calendar one beyond that, because
 * "24d ago" is a number nobody converts back into a day. The cut-over is a week,
 * which is also where `formatCompactAge` stops counting and starts printing a
 * date, so this module owns the phrasing rather than the arithmetic.
 */

const RELATIVE_LIMIT_MS = 7 * 24 * 60 * 60 * 1000
const JUST_NOW_MS = 60 * 1000

/** `just now`, `10m ago`, or `on Sep 23` once the moment is a week old. */
function agePhrase(at: number, now: number): string {
  if (now - at < JUST_NOW_MS) return 'just now'
  if (now - at < RELATIVE_LIMIT_MS) return `${formatCompactAge(at, now)} ago`
  return `on ${formatDate(at)}`
}

/** The About line for the last check: `Last checked 10m ago`. */
export function updateCheckedLabel(at: number | null | undefined, now: number): string {
  if (typeof at !== 'number' || !Number.isFinite(at)) return 'Not checked for updates yet'
  return `Last checked ${agePhrase(at, now)}`
}

/**
 * The About line for the last applied update. The version the app runs is
 * already in the header, so this names only what was replaced: without it a
 * "last updated" line says nothing the version row does not.
 */
export function updateAppliedLabel(
  at: number | null | undefined,
  fromVersion: string | null | undefined,
  now: number
): string {
  if (typeof at !== 'number' || !Number.isFinite(at)) return ''
  const replaced = fromVersion ? ` from v${fromVersion}` : ''
  return `Updated${replaced} ${agePhrase(at, now)}`
}

/** Absolute stamps for the tooltips, where the exact moment belongs. */
export function updateTimelineTimestamp(at: number | null | undefined): string {
  if (typeof at !== 'number' || !Number.isFinite(at)) return ''
  return formatDateTime(at)
}

/** The exact check moment, for the hover tooltip behind the relative label. */
export function updateCheckedTooltip(at: number | null | undefined): string {
  const stamp = updateTimelineTimestamp(at)
  return stamp ? `Last check for a new release: ${stamp}` : 'No update check has run yet'
}

/** The exact update moment and what it replaced, for the hover tooltip. */
export function updateAppliedTooltip(
  at: number | null | undefined,
  fromVersion: string | null | undefined
): string {
  const stamp = updateTimelineTimestamp(at)
  if (!stamp) return 'No update has been applied since the app started recording them'
  return fromVersion
    ? `Updated from v${fromVersion} on ${stamp}`
    : `Updated to this version on ${stamp}`
}
