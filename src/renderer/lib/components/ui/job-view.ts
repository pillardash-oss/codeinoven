/**
 * The vocabulary a background job's panel and dock chip share.
 *
 * Both are presentational: a job owner resolves its own steps into these views
 * and renders them, so the worktree runs, the pull request batches and the
 * syncs between checkouts draw the same panel without any one of them knowing
 * about another's job shape.
 */

/** Where one step of a run sits relative to the run itself. */
export type JobStepState = 'complete' | 'active' | 'failed' | 'pending'

/** One checklist line, with its state already resolved by the job's owner. */
export interface JobStepView {
  id: string
  /** The line as the user reads it, e.g. `Close #149 - Bump lodash`. */
  label: string
  state: JobStepState
  /** An extra line under the label, e.g. why this step failed. */
  detail?: string
}

/** How a run stands as a whole. `cancelled` is work that never happened
 *  because the user backed out: it is not a failure, and it must end the panel's
 *  wait instead of leaving it armed for a prompt that will not come. */
export type JobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled'

/** One minimized run, as the shared dock row draws it. */
export interface JobDockEntry {
  id: string
  /** The project the run belongs to, or an empty string when it has none. */
  project: string
  title: string
  /** What the run is doing now, or how it ended. */
  statusLabel: string
  status: JobStatus
}

/** What the dock needs to know about a run to decide whether it gets a chip. */
export interface JobDockState {
  minimized: boolean
  backgrounded: boolean
  status: JobStatus
}

/**
 * Whether a run belongs in the dock row right now.
 *
 * Minimizing asks for the chip immediately: the panel collapses into it. Sending
 * a run to the background is the stronger gesture - no chip while it works, so
 * nothing of it is left on screen - and the chip appears once it settles, which
 * is the only way back to what the run left behind.
 */
export function showsJobChip(job: JobDockState): boolean {
  return job.minimized || (job.backgrounded && job.status !== 'running')
}
