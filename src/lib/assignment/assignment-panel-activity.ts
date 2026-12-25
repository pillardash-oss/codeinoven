import {
  workerReportsToCoordinator,
  type AssignmentTask,
  type AssignmentTaskStatus,
  type Thread
} from '../types'

/** Which group of tasks the Assignment coordinator panel shows. */
export type AssignmentTaskFilter = 'all' | 'done' | 'active' | 'blocked' | 'pending' | 'attention'

const ACTIVE_TASK_STATUSES: readonly AssignmentTaskStatus[] = [
  'running',
  'reported',
  'auditing',
  'rework'
]

const FILTER_STATUSES: Readonly<
  Record<Exclude<AssignmentTaskFilter, 'all' | 'active'>, readonly AssignmentTaskStatus[]>
> = {
  done: ['completed'],
  blocked: ['blocked'],
  pending: ['planned', 'ready'],
  attention: ['attention', 'failed', 'stopped']
}

/**
 * Whether the task's Assignment lifecycle is frozen by the user switching
 * reporting off for its still-running worker.
 *
 * Such a worker is a private iteration loop the user drives: its task stopped
 * advancing with the worker's own turns and the panel must read the worker
 * thread's live state instead of the frozen `running` task status.
 */
export function assignmentTaskIsPrivateLoop(
  task: AssignmentTask,
  linkedWorker: Thread | undefined
): boolean {
  return (
    task.status === 'running' &&
    linkedWorker !== undefined &&
    !workerReportsToCoordinator(linkedWorker.settings)
  )
}

/** Whether a task is genuinely working now, not merely frozen as running. */
export function assignmentTaskIsWorkingNow(
  task: AssignmentTask,
  linkedWorker: Thread | undefined,
  isWorkerLiveWorking: (worker: Thread) => boolean
): boolean {
  if (!ACTIVE_TASK_STATUSES.includes(task.status)) return false
  if (!assignmentTaskIsPrivateLoop(task, linkedWorker)) return true
  return linkedWorker !== undefined && isWorkerLiveWorking(linkedWorker)
}

/** Whether one task belongs in the panel's selected status filter. */
export function assignmentTaskMatchesFilter(
  task: AssignmentTask,
  filter: AssignmentTaskFilter,
  linkedWorker: Thread | undefined,
  isWorkerLiveWorking: (worker: Thread) => boolean
): boolean {
  if (filter === 'all') return true
  if (filter === 'active') {
    return assignmentTaskIsWorkingNow(task, linkedWorker, isWorkerLiveWorking)
  }
  return FILTER_STATUSES[filter].includes(task.status)
}

/**
 * Whether any task still belongs to the Assignment lifecycle and has not
 * completed. A reporting-off worker's running task is excluded: its private
 * loop never hands work back, so it must not make the coordinator panel claim
 * coordination is stalled after that worker has finished.
 */
export function assignmentHasUnresolvedLifecycleWork(
  tasks: readonly AssignmentTask[],
  linkedWorkerFor: (task: AssignmentTask) => Thread | undefined
): boolean {
  return tasks.some(
    (task) =>
      task.status !== 'completed' && !assignmentTaskIsPrivateLoop(task, linkedWorkerFor(task))
  )
}
