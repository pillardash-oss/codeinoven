/** Severity the Exceptions panel draws a captured failure with. */
export type AppErrorKind = 'error' | 'warning'

/**
 * One captured exception as the main process reports it to a renderer's
 * Exceptions tab.
 *
 * The main process keeps a bounded copy of these so a failure raised while no
 * window existed (a parked app, a background run, or boot) still reaches the
 * panel when a renderer attaches, instead of living only in the durable log.
 */
export interface AppErrorRecord {
  id: string
  kind: AppErrorKind
  message: string
  timestamp: number
  count: number
  details?: string
  projectId?: string
  threadId?: string
}
