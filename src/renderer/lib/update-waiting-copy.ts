import type { UpdaterWaitingWork } from '$shared/ipc-contract'

/**
 * What a pending update install is still waiting on, phrased for a surface.
 *
 * The gate reports threads, downloads and dictation separately because they are
 * different waits: a thread finishes on its own, a download finishes on its own,
 * and a voice recording has to be transcribed and pasted before it is safe to
 * restart. Naming each is the only way the rail button and the Settings card can
 * say the same true thing the gate is acting on. Shared so they never drift.
 */
const WAITING_KINDS = [
  ['threads', 'active thread'],
  ['downloads', 'running download'],
  ['speech', 'voice recording'],
  ['calls', 'browser call']
] as const

export function describeWaitingWork(work: UpdaterWaitingWork): string {
  const parts = WAITING_KINDS.flatMap(([key, noun]) => {
    const count = work[key]
    return count > 0 ? [`${count} ${noun}${count === 1 ? '' : 's'}`] : []
  })
  return parts.length === 0 ? 'active work' : parts.join(' and ')
}
