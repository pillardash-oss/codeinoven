import { describe, expect, it } from 'vitest'
import {
  assignmentHasUnresolvedLifecycleWork,
  assignmentTaskIsWorkingNow,
  assignmentTaskMatchesFilter
} from '$shared/assignment/assignment-panel-activity'
import type { AssignmentTask, AssignmentTaskStatus, Thread } from '$shared/types'

function task(status: AssignmentTaskStatus = 'running'): AssignmentTask {
  return {
    id: 'floating-media-resize',
    phaseId: 'media',
    title: 'Floating media resizing',
    description: 'Resize from the grabbed edge.',
    prompt: 'Fix floating media resizing.',
    owner: 'worker',
    dependsOn: [],
    expectedFiles: [],
    auditChecklist: [],
    status,
    threadId: 'worker-1'
  }
}

function worker(reporting: boolean, status: Thread['status'] = 'completed'): Thread {
  return {
    id: 'worker-1',
    projectId: 'project-1',
    title: 'wrk-ephraim: floating media',
    status,
    read: true,
    createdAt: 0,
    updatedAt: 0,
    assignmentRole: 'worker',
    assignmentId: 'assignment-1',
    assignmentTaskId: 'floating-media-resize',
    coordinatorThreadId: 'coordinator-1',
    settings: {
      harnessId: 'pi',
      providerId: 'openai',
      modelId: 'gpt-5',
      thinkingLevel: 'medium',
      permissionLevel: 'auto_review',
      reportToCoordinator: reporting
    }
  } as Thread
}

describe('Assignment coordinator panel activity', () => {
  it('does not count a finished non-reporting worker as active', () => {
    const entry = task('running')
    const linked = worker(false, 'completed')
    const isLive = (): boolean => false
    expect(assignmentTaskIsWorkingNow(entry, linked, isLive)).toBe(false)
    expect(assignmentTaskMatchesFilter(entry, 'active', linked, isLive)).toBe(false)
    expect(assignmentTaskMatchesFilter(entry, 'done', linked, isLive)).toBe(false)
  })

  it('still counts a non-reporting worker that is actually working', () => {
    const entry = task('running')
    const linked = worker(false, 'executing')
    const isLive = (candidate: Thread): boolean => candidate.id === linked.id
    expect(assignmentTaskIsWorkingNow(entry, linked, isLive)).toBe(true)
    expect(assignmentTaskMatchesFilter(entry, 'active', linked, isLive)).toBe(true)
  })

  it('keeps a reporting worker active while it has not reported yet', () => {
    const entry = task('running')
    const linked = worker(true, 'completed')
    const isLive = (): boolean => false
    expect(assignmentTaskIsWorkingNow(entry, linked, isLive)).toBe(true)
    expect(assignmentTaskMatchesFilter(entry, 'active', linked, isLive)).toBe(true)
  })

  it('does not label the Assignment stalled just because a private worker finished', () => {
    const entries = [task('completed'), task('running')]
    const linked = worker(false, 'completed')
    expect(assignmentHasUnresolvedLifecycleWork(entries, () => linked)).toBe(false)
    expect(assignmentHasUnresolvedLifecycleWork([task('ready')], () => linked)).toBe(true)
  })
})
